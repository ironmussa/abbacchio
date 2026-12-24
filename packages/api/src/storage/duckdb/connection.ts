/**
 * The DuckDB file: one connection writes, in turns, and each read gets its own
 * connection inside a read-only transaction.
 */
import { mkdirSync } from 'fs';
import { join, resolve, sep } from 'path';

import type { DuckDBConnection, DuckDBInstance, DuckDBValue } from '@duckdb/node-api';

import type { SqlRow } from '../store.js';
import { KINDS, quote, SCHEMA_SQL, STAGING_SQL, TABLES, type Kind } from './schema.js';

export type Param = string | number | boolean | null;

/** A cell in the order of the table's columns. */
export type Cell = string | number | boolean | null;

export interface ArchiveFile {
  path: string;
  kind: Kind;
  day: number;
  rows: number;
  bytes: number;
  minTime: number;
  maxTime: number;
  maxSeq: number;
}

/** `StatementType.SELECT`: importing the enum would load the driver with this module. */
export const SELECT_STATEMENT = 1;

type FileFilter = (file: ArchiveFile) => boolean;

/** Whole numbers are bound as integers: a DOUBLE cannot be a LIMIT and compares slower. */
const isWhole = (value: Param): value is number => Number.isSafeInteger(value);

const toDuck = (value: Param): DuckDBValue => (isWhole(value) ? BigInt(value) : value);

const isBigInt = (value: DuckDBValue): value is bigint => typeof value === 'bigint';

const isPlain = (value: DuckDBValue): value is string | number | boolean =>
  ['string', 'number', 'boolean'].includes(typeof value);

/** Numbers come back as JS numbers, like from SQLite; dates, lists and the rest as text. */
export function toCell(value: DuckDBValue): SqlRow[string] {
  if (value === null || value === undefined) return null;

  if (isBigInt(value)) return Number(value);

  return isPlain(value) ? value : String(value);
}

async function select<Row>(
  connection: DuckDBConnection,
  sql: string,
  params: Param[] = [],
): Promise<Row[]> {
  const reader = await connection.runAndReadAll(sql, params.map(toDuck));
  const names = reader.deduplicatedColumnNames();

  // SAFETY: each caller names the row shape its SELECT list produces.
  return reader
    .getRows()
    .map((row) => Object.fromEntries(row.map((v, i) => [names[i], toCell(v)]))) as Row[];
}

/** One consistent view of the hot tables and the archive. */
export class ReadSession {
  constructor(
    readonly connection: DuckDBConnection,
    readonly files: readonly ArchiveFile[],
  ) {}

  all<Row>(sql: string, params?: Param[]): Promise<Row[]> {
    return select<Row>(this.connection, sql, params);
  }

  /** The rows of a table for a FROM clause: the recent ones and the archived files that `needs` keeps. */
  table(kind: Kind, needs: FileFilter = () => true): string {
    return relation(
      kind,
      this.files.filter((f) => f.kind === kind && needs(f)),
    );
  }

  archive(kind: Kind): string | null {
    const files = this.files.filter((f) => f.kind === kind);

    return files.length > 0 ? parquet(files) : null;
  }
}

const parquet = (files: ArchiveFile[]) =>
  `read_parquet([${files.map((f) => quote(f.path)).join(', ')}])`;

function relation(kind: Kind, files: ArchiveFile[]): string {
  return files.length === 0
    ? `hot.${kind}`
    : `(FROM hot.${kind} UNION ALL BY NAME FROM ${parquet(files)})`;
}

/** Paths are stored relative to the archive, so its directory can be moved. */
const liveFilesSql = (archiveDirectory: string) =>
  `SELECT ${quote(archiveDirectory + sep)} || path AS path, kind, day, row_count AS rows, bytes, min_time AS minTime,
    max_time AS maxTime, max_seq AS maxSeq
  FROM hot.archive_files WHERE NOT deleted ORDER BY day, path`;

export class DuckDbFile {
  readonly archiveDirectory: string;
  private turn: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly writer: DuckDBConnection,
    archiveDirectory: string,
  ) {
    this.archiveDirectory = archiveDirectory;
  }

  static async open(
    directory: string,
    options: { memoryLimit: string; threads: number },
  ): Promise<DuckDbFile> {
    const { DuckDBInstance: Instance } = await loadDriver();
    const root = resolve(directory);
    const archiveDirectory = join(root, 'archive');

    mkdirSync(archiveDirectory, { recursive: true });

    const instance = await Instance.create(join(root, 'telemetry.duckdb'), {
      memory_limit: options.memoryLimit,
      threads: String(options.threads),
      // Everything needed is built in: never download code.
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
    });

    try {
      const writer = await instance.connect();

      for (const sql of [...SCHEMA_SQL, ...STAGING_SQL]) await writer.run(sql);

      // Free SQL runs in this process: it may read the archive and nothing else.
      await writer.run(`SET allowed_directories = [${quote(`${archiveDirectory}/`)}]`);
      await writer.run('SET enable_external_access = false');
      await writer.run('SET lock_configuration = true');

      const file = new DuckDbFile(instance, writer, archiveDirectory);

      await file.write(() => file.refreshViews());

      return file;
    } catch (err) {
      instance.closeSync();
      throw err;
    }
  }

  /** Runs `work` in a transaction, after the writes asked for before it. */
  write<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(async () => {
      await this.writer.run('BEGIN');

      try {
        const result = await work();

        await this.writer.run('COMMIT');

        return result;
      } catch (err) {
        await this.writer.run('ROLLBACK').catch(() => {});
        throw err;
      }
    });

    this.turn = run.catch(() => {});

    return run;
  }

  /** Statements for use inside `write`. */
  async run(sql: string, params: Param[] = []): Promise<number> {
    return (await this.writer.run(sql, params.map(toDuck))).rowsChanged;
  }

  select<Row>(sql: string, params?: Param[]): Promise<Row[]> {
    return select<Row>(this.writer, sql, params);
  }

  liveFiles(): Promise<ArchiveFile[]> {
    return this.select<ArchiveFile>(liveFilesSql(this.archiveDirectory));
  }

  async append(kind: Kind, rows: Cell[][], staged = false): Promise<void> {
    if (rows.length === 0) return;

    const { columns } = TABLES[kind];

    const appender = staged
      ? await this.writer.createAppender(`staged_${kind}`, 'main', 'temp')
      : await this.writer.createAppender(kind, 'hot');

    try {
      for (const row of rows) {
        columns.forEach(([, type], i) => {
          const value = row[i];

          if (value === null) appender.appendNull();
          else if (type === 'BIGINT') appender.appendBigInt(BigInt(Math.trunc(Number(value))));
          else if (type === 'INTEGER') appender.appendInteger(Math.trunc(Number(value)));
          else if (type === 'DOUBLE') appender.appendDouble(Number(value));
          else if (type === 'BOOLEAN') appender.appendBoolean(Boolean(value));
          else appender.appendVarchar(String(value));
        });
        appender.endRow();
      }

      appender.flushSync();
    } finally {
      appender.closeSync();
    }
  }

  /** The views free SQL reads. Part of every write that changes which files are live. */
  async refreshViews(): Promise<void> {
    const files = await this.liveFiles();

    for (const kind of KINDS) {
      const rows = relation(
        kind,
        files.filter((f) => f.kind === kind),
      );

      await this.run(`CREATE OR REPLACE VIEW main.${kind} AS SELECT * EXCLUDE (seq) FROM ${rows}`);
    }
  }

  async read<T>(work: (session: ReadSession) => Promise<T>): Promise<T> {
    const connection = await this.instance.connect();

    try {
      await connection.run('BEGIN TRANSACTION READ ONLY');

      const files = await select<ArchiveFile>(connection, liveFilesSql(this.archiveDirectory));

      return await work(new ReadSession(connection, files));
    } finally {
      await connection.run('ROLLBACK').catch(() => {});
      connection.closeSync();
    }
  }

  /** Runs a statement on the side, without holding up the writer. */
  async runAside(sql: string): Promise<void> {
    const connection = await this.instance.connect();

    try {
      await connection.run(sql);
    } finally {
      connection.closeSync();
    }
  }

  async close(): Promise<void> {
    await this.turn;
    this.writer.closeSync();
    this.instance.closeSync();
  }
}

async function loadDriver(): Promise<typeof import('@duckdb/node-api')> {
  try {
    return await import('@duckdb/node-api');
  } catch (err) {
    throw new Error(
      'The duckdb-parquet storage needs the package @duckdb/node-api. Install it next to @abbacchio/api (bun add @duckdb/node-api), or unset ABBACCHIO_STORAGE.',
      { cause: err },
    );
  }
}
