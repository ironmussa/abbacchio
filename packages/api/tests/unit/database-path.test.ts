import { describe, it, expect, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { LogDatabase } from '../../src/lib/database.js';

// Bun on Windows throws for mkdirSync of an existing '.' or '..' even with
// recursive: true, and dirname() of ':memory:' and of a bare file name is '.'.
describe('LogDatabase path', () => {
  const startDir = process.cwd();
  const dirs: string[] = [];

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'abbacchio-db-path-'));
    dirs.push(dir);

    return dir;
  }

  afterEach(() => {
    process.chdir(startDir);

    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('opens a database in memory', () => {
    const db = new LogDatabase({ path: ':memory:' });

    expect(db.executeSql('SELECT 1 AS one').rows[0]?.one).toBe(1);
    db.close();
  });

  it('opens a file in the current directory', () => {
    const dir = tempDir();
    process.chdir(dir);

    const db = new LogDatabase({ path: 'logs.db' });
    db.close();

    expect(existsSync(join(dir, 'logs.db'))).toBe(true);
  });

  it('opens a file in the parent directory', () => {
    const dir = tempDir();
    const child = join(dir, 'child');
    mkdirSync(child);
    process.chdir(child);

    const db = new LogDatabase({ path: '../logs.db' });
    db.close();

    expect(existsSync(join(dir, 'logs.db'))).toBe(true);
  });

  it('creates the directories of a file that does not exist yet', () => {
    const path = join(tempDir(), 'a', 'b', 'logs.db');

    const db = new LogDatabase({ path });
    db.close();

    expect(existsSync(path)).toBe(true);
  });
});
