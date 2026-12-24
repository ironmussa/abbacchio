import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { DuckDbStore } from '../../src/storage/duckdb/duckdb-store.js';
import { importSqlite } from '../../src/storage/duckdb/import-sqlite.js';
import { SqliteStore } from '../../src/storage/sqlite-store.js';
import type { TelemetryStore } from '../../src/storage/store.js';
import { describeStoreContract } from './store-contract.js';

const DAY = 86_400_000;

describeStoreContract('duckdb', (directory) => DuckDbStore.open({ directory }));

/** The same contract with every row already in Parquet when it is read. */
const openArchived = async (directory: string) => {
  const store = await DuckDbStore.open({ directory });

  // Late rows wait for a bigger file, so only the first read of a day archives it.
  const archived = <K extends keyof TelemetryStore>(name: K) => {
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- forwards every method as it is
    const original = store[name].bind(store) as (...args: unknown[]) => unknown;

    Object.assign(store, {
      [name]: async (...args: unknown[]) => {
        await store.maintain();

        return original(...args);
      },
    });
  };

  (
    [
      'queryLogs',
      'logsAfter',
      'logsBefore',
      'logCounts',
      'channels',
      'spanSamples',
      'metricSamples',
      'metricPointsSince',
      'spanNames',
      'versions',
      'activity',
      'errorLogs',
      'spanProfiles',
      'executeSql',
      'clear',
      'deleteChannel',
    ] as const
  ).forEach(archived);

  return store;
};

describeStoreContract('duckdb archive', openArchived, { knowsArchivedRepeats: false });

describe('duckdb-parquet archive', () => {
  const NOW = Date.UTC(2026, 5, 10, 12);
  let directory: string;
  let store: DuckDbStore;
  let sequence = 0;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'abbacchio-duckdb-'));
    store = await DuckDbStore.open({ directory });
  });

  afterEach(async () => {
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const files = () =>
    readdirSync(join(directory, 'archive'), { recursive: true, encoding: 'utf8' })
      .filter((f) => f.includes('.parquet'))
      .sort();

  function logs(count: number, daysAgo: number, channel = 'app'): void {
    store.insertLogs(
      Array.from({ length: count }, (_, i) => ({
        id: `id-${sequence++}`,
        level: 30,
        levelLabel: 'info' as const,
        time: NOW - daysAgo * DAY + i,
        msg: `message ${i}`,
        channel,
        data: { i },
      })),
    );
  }

  it('writes one file per finished day, and keeps the recent ones in DuckDB', async () => {
    logs(10, 3);
    logs(10, 2);
    logs(10, 1);
    logs(10, 0);
    await store.maintain(NOW);

    expect(files()).toEqual(['logs/2026-06-07/part-1.parquet', 'logs/2026-06-08/part-1.parquet']);
    expect((await store.queryLogs()).total).toBe(40);
  });

  it('keeps working when its directory is moved', async () => {
    logs(10, 3);
    await store.maintain(NOW);
    await store.close();

    const moved = `${directory}-moved`;

    renameSync(directory, moved);
    directory = moved;
    store = await DuckDbStore.open({ directory });

    expect((await store.queryLogs()).total).toBe(10);
  });

  it('leaves a few late rows in DuckDB, still readable', async () => {
    logs(10, 3);
    await store.maintain(NOW);
    logs(5, 3);
    await store.maintain(NOW);

    expect(files()).toHaveLength(1);
    expect((await store.queryLogs()).total).toBe(15);
  });

  it('numbers new logs after the archived ones across a restart', async () => {
    logs(3, 3);
    await store.maintain(NOW);
    await store.close();
    store = await DuckDbStore.open({ directory });
    logs(2, 0);

    expect(await store.logsAfter('id-gone')).toHaveLength(5);

    const [last] = (await store.queryLogs({ until: NOW - 2 * DAY, limit: 1 })).logs;

    expect(await store.logsAfter(last.id)).toHaveLength(2);
  });

  it('removes a channel from the archived files and keeps the others', async () => {
    logs(10, 3, 'app');
    logs(4, 3, 'other');
    logs(10, 4, 'app');
    await store.maintain(NOW);
    await store.clear('app');

    expect(await store.logCounts()).toMatchObject({ total: 4 });
    expect(await store.channels()).toEqual(['other']);

    // The old files go with the next start, when no read can be using them.
    await store.close();
    store = await DuckDbStore.open({ directory });

    expect(files()).toEqual(['logs/2026-06-07/part-2.parquet']);
    expect((await store.queryLogs()).total).toBe(4);
  });

  it('drops the oldest days when the archive is over its size', async () => {
    await store.close();
    store = await DuckDbStore.open({ directory, maxArchiveBytes: 1 });
    logs(10, 3);
    logs(10, 0);
    await store.maintain(NOW);

    expect((await store.queryLogs()).total).toBe(10);
  });

  it('neither loses nor repeats rows when it stops before a file is registered', async () => {
    logs(10, 3);
    await store.queryLogs();

    // What a stop leaves: a finished file nobody registered, and a partial one.
    await store.maintain(NOW - 10 * DAY);
    const orphan = join(directory, 'archive/logs/2026-06-07');

    await Bun.write(join(orphan, 'part-1.parquet'), 'not registered');
    writeFileSync(join(orphan, 'part-2.parquet.tmp'), 'partial');
    await store.maintain(NOW);

    expect(files()).toContain('logs/2026-06-07/part-2.parquet');
    expect((await store.queryLogs()).total).toBe(10);
  });

  it('writes and reads while it archives', async () => {
    logs(6000, 3);

    const archiving = store.maintain(NOW);
    const totals: number[] = [];

    for (let i = 0; i < 20; i++) {
      logs(1, 0);
      totals.push((await store.queryLogs({ limit: 1 })).total);
    }

    await archiving;

    expect(totals).toEqual(Array.from({ length: 20 }, (_, i) => 6001 + i));
    expect((await store.queryLogs()).total).toBe(6020);
  });

  it('accepts values other engines tolerate', async () => {
    store.insertLogs([
      {
        id: 'odd',
        level: 35.5,
        levelLabel: 'info',
        time: Number.NaN,
        msg: 'null \u0000 byte, lone \ud800 surrogate, 100%_\\',
        channel: "it's",
        data: {},
      },
    ]);

    expect((await store.queryLogs({ channel: "it's", search: '100%_\\' })).total).toBe(1);
  });

  describe('SQL', () => {
    const rejected = [
      'WITH x AS (DELETE FROM hot.logs RETURNING *) SELECT * FROM x',
      "SELECT * FROM read_text('/etc/passwd')",
      "COPY logs TO '/tmp/abbacchio-leak.csv'",
      'SET enable_external_access = true',
      'DROP TABLE hot.logs',
      'INSTALL httpfs',
    ];

    it.each(rejected)('refuses %s', async (sql) => {
      logs(3, 0);

      await expect(store.executeSql(sql)).rejects.toThrow();
      expect((await store.queryLogs()).total).toBe(3);
      expect(existsSync('/tmp/abbacchio-leak.csv')).toBe(false);
    });

    it('answers the functions the SQLite queries use', async () => {
      store.insertLogs([
        {
          id: 'a',
          level: 50,
          levelLabel: 'error',
          time: NOW,
          msg: 'x',
          channel: 'app',
          data: { 'log.namespace': 'db' },
        },
      ]);

      const { rows } = await store.executeSql(
        `SELECT datetime(time/1000, 'unixepoch') AS at, SUM(level >= 50) AS errors,
                json_extract(data, '$."log.namespace"') AS ns, unixepoch() > 0 AS now
         FROM logs GROUP BY ALL`,
      );

      expect(rows).toEqual([{ at: '2026-06-10 12:00:00', errors: 1, ns: 'db', now: true }]);
    });
  });

  it('imports a SQLite database once, oldest first', async () => {
    const path = join(directory, 'logs.db');
    const sqlite = new SqliteStore({ path, ttlMs: 0, maxLogs: 0 });
    const attributes = { 'service.version': '1.0' };

    sqlite.insertLogs([
      { id: 'b', level: 30, levelLabel: 'info', time: 2, msg: 'one', channel: 'app', data: {} },
      { id: 'a', level: 50, levelLabel: 'error', time: 1, msg: 'two', channel: 'app', data: {} },
    ]);
    sqlite.insertMetrics([
      { name: 'm', type: 'Gauge', channel: 'app', timeUnixNano: 5e6, value: 1.5, attributes },
    ]);
    sqlite.insertSpans([
      {
        traceId: 't',
        spanId: 's',
        name: 'n',
        startTimeMs: 3,
        endTimeMs: 4,
        channel: 'app',
        attributes,
      },
    ]);
    await sqlite.close();
    new Database(path).run('UPDATE logs SET data = NULL');

    expect(await importSqlite(path, store)).toEqual({ logs: 2, metrics: 1, traces: 1 });
    expect((await store.logsAfter('b')).map((l) => l.id)).toEqual(['a']);
    expect((await store.spanSamples('n', {})).samples).toEqual([{ durationMs: 1, error: false }]);
    expect(await store.versions()).toMatchObject([{ version: '1.0', spans: 1, metricPoints: 1 }]);
    await expect(importSqlite(path, store)).rejects.toThrow('already has data');
  });
});
