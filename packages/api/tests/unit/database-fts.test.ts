import { Database } from 'bun:sqlite';
import { describe, it, expect, afterEach } from 'bun:test';

import { LogDatabase } from '../../src/lib/database.js';
import { LogBuffer } from '../../src/lib/log-buffer.js';

function open(): LogDatabase {
  return new LogDatabase({ path: process.env.SQLITE_PATH, maxLogs: 0, ttlMs: 0 });
}

function matches(db: LogDatabase, search: string): string[] {
  return db.query({ search, order: 'asc' }).logs.map((log) => log.msg);
}

// Change the file the way another writer would, while no LogDatabase has it open.
function alter(statements: string[]): void {
  const raw = new Database(process.env.SQLITE_PATH!);

  for (const sql of statements) raw.run(sql);
  raw.close();
}

function triggerNames(): string[] {
  const raw = new Database(process.env.SQLITE_PATH!, { readonly: true });

  const rows = raw
    .prepare<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all();

  raw.close();

  return rows.map((row) => row.name);
}

describe('LogDatabase full-text index', () => {
  let db: LogDatabase;

  afterEach(() => db.close());

  it('indexes every flush, including rows that reuse the rowids of deleted ones', () => {
    db = open();
    const buffer = new LogBuffer();

    db.insertBatch([buffer.add({ msg: 'alpha one' }), buffer.add({ msg: 'alpha two' })]);
    db.flush();
    db.insert(buffer.add({ msg: 'alpha three', user: 'carol' }));
    db.flush();

    expect(matches(db, 'alpha')).toEqual(['alpha one', 'alpha two', 'alpha three']);
    expect(matches(db, 'carol')).toEqual(['alpha three']);

    db.clear();
    db.insert(buffer.add({ msg: 'beta one' }));
    db.flush();

    expect(matches(db, 'alpha')).toEqual([]);
    expect(matches(db, 'beta')).toEqual(['beta one']);
  });

  it('drops the insert trigger an older version left in the file', () => {
    db = open();
    db.close();
    alter([
      `CREATE TRIGGER logs_fts_insert AFTER INSERT ON logs BEGIN
         INSERT INTO logs_fts(rowid, msg, data) VALUES (new.rowid, new.msg, new.data);
       END`,
    ]);

    db = open();
    db.insert(new LogBuffer().add({ msg: 'gamma' }));
    db.flush();

    expect(triggerNames()).toEqual(['logs_fts_delete']);
    expect(matches(db, 'gamma')).toEqual(['gamma']);
  });

  it('indexes the rows the Rust server left above its watermark', () => {
    db = open();
    const buffer = new LogBuffer();

    db.insert(buffer.add({ msg: 'indexed before' }));
    db.flush();
    db.close();

    // What packages/api-rs leaves behind: a watermark, a guarded delete trigger
    // and a row that never reached the index.
    alter([
      'CREATE TABLE logs_fts_state (id INTEGER PRIMARY KEY CHECK (id = 1), indexed_rowid INTEGER NOT NULL)',
      'INSERT INTO logs_fts_state (id, indexed_rowid) SELECT 1, MAX(rowid) FROM logs',
      'DROP TRIGGER logs_fts_delete',
      `CREATE TRIGGER logs_fts_delete AFTER DELETE ON logs
       WHEN old.rowid <= (SELECT indexed_rowid FROM logs_fts_state) BEGIN
         INSERT INTO logs_fts(logs_fts, rowid, msg, data) VALUES('delete', old.rowid, old.msg, old.data);
       END`,
      "INSERT INTO logs (id, level, level_label, time, msg) VALUES ('left-behind', 30, 'info', 5, 'indexed late')",
    ]);

    db = open();

    expect(matches(db, 'indexed').sort()).toEqual(['indexed before', 'indexed late']);

    db.clear();

    expect(matches(db, 'indexed')).toEqual([]);
  });
});
