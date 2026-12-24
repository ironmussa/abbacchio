/**
 * Moves whole days from DuckDB to Parquet, and keeps the archive within its
 * size.
 *
 * A file becomes part of the store in the same transaction that deletes its
 * rows from DuckDB, so stopping at any point neither loses nor repeats a row.
 * At worst it leaves a file nobody reads.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
} from 'fs';
import { dirname, join, relative } from 'path';

import type { ArchiveFile, DuckDbFile } from './connection.js';
import { KINDS, quote, TABLES, type Kind } from './schema.js';

const DAY_MS = 86_400_000;

/** Late rows of an archived day wait in DuckDB until they are worth a file. */
const MIN_LATE_ROWS = 5000;

/** A read that started before a file was dropped may still be using it. */
const UNLINK_DELAY_MS = 5 * 60_000;

const PARQUET_OPTIONS =
  '(FORMAT parquet, COMPRESSION zstd, COMPRESSION_LEVEL 19, PARQUET_VERSION v2, ROW_GROUP_SIZE 100000)';

interface DayRows {
  day: number;
  rows: number;
  minTime: number;
  maxTime: number;
  maxSeq: number;
}

interface Checksum {
  rows: number;
  sum: string | null;
}

function syncToDisk(path: string, flags: 'r' | 'r+'): void {
  const file = openSync(path, flags);

  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

export class Archive {
  private busy: Promise<unknown> = Promise.resolve();
  private readonly dropped = new Map<string, number>();

  constructor(
    private readonly db: DuckDbFile,
    private readonly options: { hotMs: number; maxBytes: number },
  ) {}

  /** Archiving and deleting take turns: a day being copied must not bring back a deleted channel. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.busy.then(work);

    this.busy = run.catch(() => {});

    return run;
  }

  /** Archives the days that are old enough, then applies the size limit. */
  maintain(now: number): Promise<void> {
    return this.exclusive(async () => {
      for (const kind of KINDS) {
        for (const day of await this.finishedDays(kind, now)) await this.archiveDay(kind, day);
      }

      await this.applyLimit();
      this.unlinkDropped(now);
    });
  }

  private async finishedDays(kind: Kind, now: number): Promise<DayRows[]> {
    const { timeMs } = TABLES[kind];
    const firstHotDay = Math.floor((now - this.options.hotMs) / DAY_MS);

    return this.db.read((session) =>
      session.all<DayRows>(
        `WITH days AS (
           SELECT ${timeMs} // ${DAY_MS} AS day, COUNT(*) AS rows, MIN(${timeMs}) AS minTime,
                  MAX(${timeMs}) AS maxTime, MAX(seq) AS maxSeq
           FROM hot.${kind} WHERE ${timeMs} < ? GROUP BY 1
         )
         FROM days WHERE rows >= ${MIN_LATE_ROWS} OR day NOT IN (
           SELECT day FROM hot.archive_files WHERE kind = '${kind}' AND NOT deleted
         ) ORDER BY day`,
        [firstHotDay * DAY_MS],
      ),
    );
  }

  private async archiveDay(kind: Kind, day: DayRows): Promise<void> {
    const { timeMs, archiveOrder } = TABLES[kind];
    // `seq` leaves out rows that arrive while the day is being written.
    const rows = `FROM hot.${kind} WHERE ${timeMs} // ${DAY_MS} = ${day.day} AND seq <= ${day.maxSeq}`;
    const path = this.freePath(kind, day.day);

    await this.writeFile(`SELECT * ${rows} ORDER BY ${archiveOrder}`, path);

    await this.db
      .write(async () => {
        const deleted = await this.db.run(`DELETE ${rows}`);

        // A span sent again meanwhile: the file has its old version. Next time.
        if (deleted !== day.rows) throw new Error(`${kind} of day ${day.day} changed`);

        await this.register({ ...day, kind, path });
      })
      .catch((err) => {
        rmSync(path, { force: true });
        throw err;
      });
  }

  private storedPath(path: string): string {
    return relative(this.db.archiveDirectory, path);
  }

  private freePath(kind: Kind, day: number): string {
    const name = new Date(day * DAY_MS).toISOString().slice(0, 10);
    const directory = join(this.db.archiveDirectory, kind, name);

    mkdirSync(directory, { recursive: true });

    for (let part = 1; ; part++) {
      const path = join(directory, `part-${part}.parquet`);

      if (!existsSync(path)) return path;
    }
  }

  /** Writes a query to a Parquet file and checks that it reads back the same. */
  private async writeFile(query: string, path: string): Promise<void> {
    const partial = `${path}.tmp`;

    try {
      await this.db.runAside(`COPY (${query}) TO ${quote(partial)} ${PARQUET_OPTIONS}`);

      const [source, copy] = await this.db.read((session) =>
        Promise.all(
          [`(${query})`, `read_parquet(${quote(partial)})`].map(async (from) => {
            const [checksum] = await session.all<Checksum>(
              `SELECT COUNT(*) AS rows, CAST(SUM(CAST(hash(t) AS HUGEINT)) AS VARCHAR) AS sum FROM ${from} t`,
            );

            return checksum;
          }),
        ),
      );

      if (source.rows !== copy.rows || source.sum !== copy.sum) {
        throw new Error(`${path} does not match the rows it was written from`);
      }

      syncToDisk(partial, 'r+');
      renameSync(partial, path);

      // Its rows are about to be deleted from DuckDB: the new name must survive a power cut.
      // Windows cannot sync a directory.
      if (process.platform !== 'win32') syncToDisk(dirname(path), 'r');
    } catch (err) {
      rmSync(partial, { force: true });
      throw err;
    }
  }

  /** Inside a write. */
  private async register(file: Omit<ArchiveFile, 'bytes'>): Promise<void> {
    await this.db.run(
      `INSERT INTO hot.archive_files
         (path, kind, day, row_count, bytes, min_time, max_time, max_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        this.storedPath(file.path),
        file.kind,
        file.day,
        file.rows,
        statSync(file.path).size,
        file.minTime,
        file.maxTime,
        file.maxSeq,
      ],
    );
    await this.db.refreshViews();
  }

  /** Inside a write. The files go later, once no read can be using them. */
  private async drop(paths: string[]): Promise<void> {
    for (const path of paths) {
      await this.db.run('UPDATE hot.archive_files SET deleted = true WHERE path = ?', [
        this.storedPath(path),
      ]);
    }

    await this.db.refreshViews();
  }

  private markDropped(paths: string[]): void {
    for (const path of paths) this.dropped.set(path, Date.now());
  }

  /** Drops the oldest days until the archive fits. */
  private async applyLimit(): Promise<void> {
    const paths = await this.db.write(async () => {
      const files = await this.db.liveFiles();
      let excess = files.reduce((sum, f) => sum + f.bytes, 0) - this.options.maxBytes;
      const tooOld: string[] = [];
      let lastDay = -Infinity;

      for (const file of files) {
        // A day goes whole, its logs with its spans and metrics.
        if (excess <= 0 && file.day !== lastDay) break;

        tooOld.push(file.path);
        excess -= file.bytes;
        lastDay = file.day;
      }

      if (tooOld.length > 0) await this.drop(tooOld);

      return tooOld;
    });

    this.markDropped(paths);
  }

  /** Deletes everything, or one channel: its archived files are written again without it. */
  clear(channel?: string): Promise<void> {
    return this.exclusive(async () => {
      if (channel === undefined) await this.clearAll();
      else await this.clearChannel(channel);
    });
  }

  private async clearAll(): Promise<void> {
    const paths = await this.db.write(async () => {
      const files = (await this.db.liveFiles()).map((f) => f.path);

      for (const kind of KINDS) await this.db.run(`DELETE FROM hot.${kind}`);

      await this.drop(files);

      return files;
    });

    this.markDropped(paths);
  }

  private async clearChannel(channel: string): Promise<void> {
    const rewritten: Array<{ old: ArchiveFile; path: string | null; rows: number }> = [];
    const files = await this.db.read(async (session) => session.files);

    for (const file of files) {
      const source = `FROM read_parquet(${quote(file.path)})`;

      const [{ kept }] = await this.db.read((session) =>
        session.all<{ kept: number }>(
          `SELECT COUNT(*) FILTER (WHERE channel <> ?) AS kept ${source}`,
          [channel],
        ),
      );

      if (kept === file.rows) continue;

      const path = kept > 0 ? this.freePath(file.kind, file.day) : null;

      if (path) {
        await this.writeFile(
          `SELECT * ${source} WHERE channel <> ${quote(channel)} ORDER BY ${TABLES[file.kind].archiveOrder}`,
          path,
        );
      }

      rewritten.push({ old: file, path, rows: kept });
    }

    await this.db.write(async () => {
      for (const kind of KINDS) {
        await this.db.run(`DELETE FROM hot.${kind} WHERE channel = ?`, [channel]);
      }

      await this.drop(rewritten.map((r) => r.old.path));

      for (const { old, path, rows } of rewritten) {
        if (path) await this.register({ ...old, path, rows });
      }
    });
    this.markDropped(rewritten.map((r) => r.old.path));
  }

  private unlinkDropped(now: number): void {
    for (const [path, droppedAt] of this.dropped) {
      if (now - droppedAt < UNLINK_DELAY_MS) continue;

      rmSync(path, { force: true });
      this.dropped.delete(path);
    }
  }

  /** Removes the files dropped before the last stop. Nothing reads them yet. */
  async removeLeftovers(): Promise<void> {
    await this.db.write(async () => {
      const rows = await this.db.select<{ path: string }>(
        'SELECT path FROM hot.archive_files WHERE deleted',
      );

      for (const { path } of rows) {
        rmSync(join(this.db.archiveDirectory, path), { force: true });
      }

      await this.db.run('DELETE FROM hot.archive_files WHERE deleted');
    });
  }

  /** Waits for the work under way. */
  async idle(): Promise<void> {
    await this.busy;
  }
}
