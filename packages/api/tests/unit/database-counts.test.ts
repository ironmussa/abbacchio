import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { LogDatabase } from '../../src/lib/database.js';
import { LogBuffer } from '../../src/lib/log-buffer.js';
import type { IncomingLog } from '../../src/types.js';

// pruneIfNeeded normally runs on a 30s timer; call it directly.
function prune(db: LogDatabase): void {
  db['pruneIfNeeded']();
}

/** The counts the table itself gives, to compare the kept tallies against. */
function countedFromTable(db: LogDatabase, channel?: string) {
  const where = channel ? `WHERE channel = '${channel}'` : '';
  const levels: Record<string, number> = {};
  const namespaces: Record<string, number> = {};

  for (const row of db.executeSql(`SELECT level_label, COUNT(*) AS n FROM logs ${where} GROUP BY 1`)
    .rows) {
    levels[String(row.level_label)] = Number(row.n);
  }

  for (const row of db.executeSql(
    `SELECT COALESCE(namespace, '(none)') AS ns, COUNT(*) AS n FROM logs ${where} GROUP BY 1`,
  ).rows) {
    namespaces[String(row.ns)] = Number(row.n);
  }

  return { levels, namespaces, total: Object.values(levels).reduce((a, b) => a + b, 0) };
}

const SAMPLE: Array<[IncomingLog, string]> = [
  [{ level: 30, msg: 'a', namespace: 'http' }, 'app-1'],
  [{ level: 30, msg: 'b' }, 'app-1'],
  [{ level: 50, msg: 'c', namespace: 'http' }, 'app-1'],
  [{ level: 40, msg: 'd', namespace: 'db' }, 'app-2'],
  [{ level: 30, msg: 'e', namespace: 'db' }, 'app-2'],
];

function addSample(db: LogDatabase) {
  const buffer = new LogBuffer();
  const entries = SAMPLE.map(([log, channel]) => buffer.add({ ...log }, channel));

  db.insertBatch(entries);
  db.flush();

  return entries;
}

describe('LogDatabase counts', () => {
  let db: LogDatabase;

  afterEach(() => db.close());

  it('counts levels and namespaces per channel and across channels', () => {
    db = new LogDatabase({ path: ':memory:', maxLogs: 0, ttlMs: 0 });
    addSample(db);

    expect(db.getCounts('app-1')).toEqual({
      levels: { info: 2, error: 1 },
      namespaces: { http: 2, '(none)': 1 },
      total: 3,
    });
    expect(db.getCounts()).toEqual(countedFromTable(db));
    expect(db.getCounts('missing')).toEqual({ levels: {}, namespaces: {}, total: 0 });
    expect(db.getChannels()).toEqual(['app-1', 'app-2']);
  });

  it('does not count a log whose id is already stored', () => {
    db = new LogDatabase({ path: ':memory:', maxLogs: 0, ttlMs: 0 });
    const entries = addSample(db);

    db.insertBatch(entries);
    db.flush();

    expect(db.getCounts().total).toBe(SAMPLE.length);
    expect(db.getCounts()).toEqual(countedFromTable(db));
  });

  it('follows the count-based prune', () => {
    db = new LogDatabase({ path: ':memory:', maxLogs: 2, ttlMs: 0 });
    addSample(db);

    prune(db); // the cap is per channel: app-1 loses its oldest log, app-2 keeps its two

    expect(db.getCounts()).toEqual(countedFromTable(db));
    expect(db.getCounts().total).toBe(4);
    expect(db.getChannels().sort()).toEqual(['app-1', 'app-2']);
  });

  it('follows the age-based prune', () => {
    db = new LogDatabase({ path: ':memory:', maxLogs: 0, ttlMs: 60_000 });
    const buffer = new LogBuffer();

    db.insertBatch([
      buffer.add({ level: 30, msg: 'old', time: Date.now() - 120_000 }, 'app-1'),
      buffer.add({ level: 50, msg: 'new' }, 'app-1'),
    ]);
    db.flush();

    prune(db);

    expect(db.getCounts('app-1')).toEqual({
      levels: { error: 1 },
      namespaces: { '(none)': 1 },
      total: 1,
    });
  });

  it('follows clearing one channel, deleting a channel and clearing everything', () => {
    db = new LogDatabase({ path: ':memory:', maxLogs: 0, ttlMs: 0 });
    addSample(db);

    db.clear('app-1');
    expect(db.getCounts()).toEqual(countedFromTable(db));
    expect(db.getChannels()).toEqual(['app-2']);

    db.deleteChannel('app-2');
    expect(db.getCounts().total).toBe(0);

    addSample(db);
    db.clear();
    expect(db.getCounts()).toEqual({ levels: {}, namespaces: {}, total: 0 });
  });

  it('loads the counts of an existing database on start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abbacchio-counts-'));
    const path = join(dir, 'logs.db');

    try {
      db = new LogDatabase({ path, maxLogs: 0, ttlMs: 0 });
      addSample(db);
      const before = db.getCounts();
      db.close();

      db = new LogDatabase({ path, maxLogs: 0, ttlMs: 0 });
      expect(db.getCounts()).toEqual(before);
      expect(db.getCounts('app-2')).toEqual(countedFromTable(db, 'app-2'));
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
      db = new LogDatabase({ path: ':memory:' });
    }
  });
});
