import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { isApiTool } from '../src/api-tools.js';
import { tools } from '../src/definitions.js';
import { SqliteSource } from '../src/source.js';
import { callTool } from '../src/tools.js';

// An empty database is enough: a tool may fail for lack of tables or
// arguments, but only a tool nobody implements answers "Unknown tool".
const dir = mkdtempSync(join(tmpdir(), 'abbacchio-mcp-definitions-'));
const dbPath = join(dir, 'logs.db');

new Database(dbPath).close();

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('announced tools', () => {
  it('have unique names', async () => {
    const names = tools.map((tool) => tool.name);

    expect(new Set(names).size).toBe(names.length);
  });

  it.each(tools.map((tool) => tool.name))('%s is answered', async (name) => {
    if (isApiTool(name)) return;

    const [first] = (await callTool(new SqliteSource(dbPath), name, {})).content;

    expect(first.type === 'text' ? first.text : '').not.toContain('Unknown tool');
  });

  it('would catch a tool nobody implements', async () => {
    const [first] = (await callTool(new SqliteSource(dbPath), 'no_such_tool', {})).content;

    expect(first.type === 'text' ? first.text : '').toContain('Unknown tool');
  });
});
