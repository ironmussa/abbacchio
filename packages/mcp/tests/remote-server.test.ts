import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/** The whole MCP server, started as Claude Code starts it, against a real Abbacchio server. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const API_CLI = join(import.meta.dir, '../../api/src/cli.ts');
const MCP = join(import.meta.dir, '../src/index.ts');
const KEY = 'remote-server-test-key';

type Settings = Record<string, string>;

function settings(home: string, extra: Settings): Settings {
  return { PATH: process.env.PATH ?? '', HOME: home, ...extra };
}

/** What one tool answers in an MCP server with these settings. */
async function ask(extra: Settings, name: string, args: Record<string, string>): Promise<string> {
  const client = new Client({ name: 'test', version: '1' });

  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [MCP],
      env: settings(mkdtempSync(join(tmpdir(), 'abbacchio-mcp-home-')), extra),
      stderr: 'ignore',
    }),
  );

  try {
    return JSON.stringify(await client.callTool({ name, arguments: args }));
  } finally {
    await client.close();
  }
}

for (const storage of ['sqlite', 'duckdb-parquet']) {
  describe(`a remote server that stores in ${storage}`, () => {
    const home = mkdtempSync(join(tmpdir(), 'abbacchio-remote-'));
    const port = String(20_000 + Math.floor(Math.random() * 40_000));
    const url = `http://localhost:${port}`;
    const remote = { ABBACCHIO_SOURCE: 'server', ABBACCHIO_URL: url, ABBACCHIO_API_KEY: KEY };
    let api: Bun.Subprocess;

    beforeAll(async () => {
      api = Bun.spawn([process.execPath, API_CLI, 'start'], {
        env: settings(home, {
          PORT: port,
          API_KEY: KEY,
          ABBACCHIO_STORAGE: storage,
          MONITOR_CHROME: 'false',
        }),
        stdout: 'ignore',
        stderr: 'ignore',
      });

      for (let i = 0; i < 200; i++) {
        if ((await fetch(`${url}/health`).catch(() => null))?.ok) break;

        await Bun.sleep(50);
      }

      const logs = [
        { level: 50, msg: 'Payment REFUSED by the bank' },
        { level: 30, msg: "it's -- done; ATTACH the invoice" },
      ];

      const sent = await fetch(`${url}/api/logs?channel=shop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': KEY },
        body: JSON.stringify({ logs }),
      });

      expect(sent.ok).toBe(true);
    }, 20_000);

    afterAll(async () => {
      api.kill();
      await api.exited;
    });

    it('finds logs whatever the case, with no database here', async () => {
      const found = await ask(remote, 'search_logs', { query: 'payment refused' });

      expect(found).toContain('Payment REFUSED by the bank');
      expect(found).not.toContain('invoice');
    });

    it('finds text that looks like SQL', async () => {
      expect(await ask(remote, 'search_logs', { query: "it's -- done; attach" })).toContain(
        'ATTACH the invoice',
      );
    });

    it('says which setting to fix when the key is wrong, without showing it', async () => {
      const wrong = 'a-wrong-key-nobody-should-see';
      const answer = await ask({ ...remote, ABBACCHIO_API_KEY: wrong }, 'get_channels', {});

      expect(answer).toContain('check that ABBACCHIO_API_KEY');
      expect(answer).not.toContain(wrong);
    });

    it('keeps reading the local file unless ABBACCHIO_SOURCE says otherwise', async () => {
      const local = { ABBACCHIO_URL: url, ABBACCHIO_API_KEY: KEY };

      expect(await ask(local, 'search_logs', { query: 'payment' })).toContain('Database not found');
    });
  });
}
