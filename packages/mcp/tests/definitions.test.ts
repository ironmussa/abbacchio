import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { isApiTool } from '../src/api-tools.js';
import { tools } from '../src/definitions.js';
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
  it('have unique names', () => {
    const names = tools.map((tool) => tool.name);

    expect(new Set(names).size).toBe(names.length);
  });

  it.each(tools.map((tool) => tool.name))('%s is answered', (name) => {
    if (isApiTool(name)) return;

    const [first] = callTool(dbPath, name, {}).content;

    expect(first.type === 'text' ? first.text : '').not.toContain('Unknown tool');
  });

  it('would catch a tool nobody implements', () => {
    const [first] = callTool(dbPath, 'no_such_tool', {}).content;

    expect(first.type === 'text' ? first.text : '').toContain('Unknown tool');
  });
});
