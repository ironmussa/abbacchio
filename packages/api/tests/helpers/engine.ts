import { afterAll, beforeEach } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { openStore, resetStore, type Engine } from '../../src/storage/index.js';

/** Runs the tests of the current `describe` on this storage engine. */
export function useEngine(engine: Engine): void {
  beforeEach(async () => {
    process.env.ABBACCHIO_STORAGE = engine;
    process.env.ENABLE_SQL_ENDPOINT = 'true';
    process.env.ABBACCHIO_DATA_DIR = mkdtempSync(join(tmpdir(), 'abbacchio-engine-'));
    await resetStore();
    await openStore();
  });

  afterAll(async () => {
    await resetStore();
    process.env.ABBACCHIO_STORAGE = 'sqlite';
    delete process.env.ABBACCHIO_DATA_DIR;
    delete process.env.ENABLE_SQL_ENDPOINT;
  });
}
