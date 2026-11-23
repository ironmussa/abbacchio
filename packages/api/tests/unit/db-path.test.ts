import { describe, it, expect } from 'bun:test';
import { homedir } from 'os';
import { join } from 'path';

import { DEFAULT_DB_PATH, resolveDbPath } from '../../src/lib/database.js';

describe('resolveDbPath', () => {
  it('defaults to ~/.abbacchio/logs.db, the file the MCP server reads', () => {
    expect(DEFAULT_DB_PATH).toBe(join(homedir(), '.abbacchio', 'logs.db'));
    expect(resolveDbPath('')).toBe(DEFAULT_DB_PATH);
  });

  it('expands a leading ~/ to the home directory', () => {
    expect(resolveDbPath('~/data/app.db')).toBe(join(homedir(), 'data', 'app.db'));
  });

  it('keeps explicit paths and :memory: as given', () => {
    expect(resolveDbPath('/var/lib/abbacchio.db')).toBe('/var/lib/abbacchio.db');
    expect(resolveDbPath('./data/logs.db')).toBe('./data/logs.db');
    expect(resolveDbPath(':memory:')).toBe(':memory:');
  });
});
