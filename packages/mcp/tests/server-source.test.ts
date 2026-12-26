import { afterEach, describe, expect, it } from 'bun:test';

import { ServerSource, type SqlResult, type Storage } from '../src/source.js';
import { callTool } from '../src/tools.js';

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(() => server?.stop(true));

/** A server that answers every query the same way and records it. */
function serve(
  answer: Partial<SqlResult> & { error?: string },
  { status = 200, storage = 'duckdb-parquet' }: { status?: number; storage?: Storage } = {},
) {
  const requests: Array<{ sql: string; key: string | null }> = [];

  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { sql } = (await request.json()) as { sql: string };

      requests.push({ sql, key: request.headers.get('X-API-KEY') });

      return Response.json(answer, { status });
    },
  });

  return {
    requests,
    source: new ServerSource({ url: `http://localhost:${server.port}`, key: 'k' }, storage),
  };
}

describe('ServerSource', () => {
  it('writes the parameters into the query, quoted, and ignores case', async () => {
    const { requests, source } = serve({ rows: [], truncated: false });

    await callTool(source, 'search_logs', { query: "it's ? broken", channel: 'app', limit: 5 });

    expect(requests).toEqual([
      {
        key: 'k',
        sql: "SELECT * FROM logs WHERE 1=1 AND channel = 'app' AND (msg ILIKE '%it''s ? broken%' OR data ILIKE '%it''s ? broken%') ORDER BY time DESC LIMIT 5",
      },
    ]);
  });

  it('hides text that looks like SQL from the check of a SQLite server', async () => {
    const { requests, source } = serve({ rows: [] }, { storage: 'sqlite' });

    await source.all('SELECT * FROM logs WHERE channel = ? AND msg LIKE ?', ['app', '%a;b%']);

    expect(requests[0].sql).toBe(
      `SELECT * FROM logs WHERE channel = 'app' AND msg LIKE CAST(X'${Buffer.from('%a;b%').toString('hex')}' AS TEXT)`,
    );
  });

  it("sends the user's query as written", async () => {
    const { requests, source } = serve({ rows: [{ n: 1 }], truncated: false });
    const sql = "SELECT COUNT(*) AS n FROM logs WHERE msg LIKE '%?%'";

    expect(await source.query(sql)).toEqual({ rows: [{ n: 1 }], truncated: false });
    expect(requests[0].sql).toBe(sql);
  });

  it("reports the server's error", async () => {
    const { source } = serve({ error: 'Only SELECT queries are allowed' }, { status: 400 });
    const result = await callTool(source, 'query_sql', { sql: 'DROP TABLE logs' });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Only SELECT queries are allowed');
  });

  it('says what to do when the server is off', async () => {
    const result = await callTool(
      new ServerSource({ url: 'http://localhost:1' }),
      'get_channels',
      {},
    );

    expect(JSON.stringify(result.content)).toContain('Start it or set ABBACCHIO_URL');
  });
});
