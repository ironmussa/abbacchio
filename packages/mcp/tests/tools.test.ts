import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { MAX_SQL_ROWS, SqliteSource } from '../src/source.js';
import { callTool, runTool } from '../src/tools.js';

const READ_ONLY_ONLY = 'Only read-only SELECT queries are allowed.';

const TRACE_1 = '0af7651916cd43dd8448eb211c80319c';
const TRACE_2 = 'b7ad6b7169203331b7ad6b7169203331';

const testDir = mkdtempSync(join(tmpdir(), 'abbacchio-mcp-test-'));
const dbPath = join(testDir, 'logs.db');
const missingPath = join(testDir, 'missing.db');

/** Same tables as createTables in packages/api/src/lib/database.ts. */
function createFixture(path: string): void {
  const db = new Database(path, { create: true });

  db.run(`
    CREATE TABLE logs (
      id TEXT PRIMARY KEY,
      level INTEGER NOT NULL,
      level_label TEXT NOT NULL,
      time INTEGER NOT NULL,
      msg TEXT NOT NULL DEFAULT '',
      namespace TEXT,
      channel TEXT NOT NULL DEFAULT 'default',
      data TEXT DEFAULT '{}',
      trace_id TEXT,
      span_id TEXT,
      source TEXT,
      instance_id TEXT,
      source_verified INTEGER NOT NULL DEFAULT 0
    )
  `);

  db.run(`
    CREATE TABLE metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      unit TEXT,
      type TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'default',
      time_unix_nano INTEGER NOT NULL,
      value REAL NOT NULL,
      attributes TEXT DEFAULT '{}'
    )
  `);

  db.run(`
    CREATE TABLE traces (
      trace_id TEXT NOT NULL,
      span_id TEXT NOT NULL,
      parent_span_id TEXT,
      name TEXT NOT NULL,
      start_time_ms INTEGER NOT NULL,
      end_time_ms INTEGER NOT NULL,
      channel TEXT NOT NULL DEFAULT 'default',
      attributes TEXT DEFAULT '{}',
      status_code INTEGER,
      status_message TEXT,
      PRIMARY KEY (trace_id, span_id)
    )
  `);

  const insertLog = db.prepare(
    'INSERT INTO logs (id, level, level_label, time, msg, namespace, channel, data, trace_id, span_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );

  insertLog.run(
    'l1',
    30,
    'info',
    1000,
    'server started',
    'http',
    'api',
    '{"port":8080}',
    null,
    null,
  );
  insertLog.run(
    'l2',
    50,
    'error',
    2000,
    'Database connection refused',
    null,
    'api',
    '{"code":"ECONNREFUSED"}',
    TRACE_1,
    'db',
  );
  insertLog.run(
    'l3',
    40,
    'warn',
    3000,
    'slow query',
    null,
    'worker',
    '{"table":"users"}',
    null,
    null,
  );
  insertLog.run('l4', 60, 'fatal', 4000, 'out of memory', null, 'worker', null, null, null);
  insertLog.run(
    'l5',
    20,
    'debug',
    500,
    'connection pool ready',
    null,
    'api',
    '{}',
    TRACE_1,
    'root',
  );

  const insertSpan = db.prepare(
    'INSERT INTO traces (trace_id, span_id, parent_span_id, name, start_time_ms, end_time_ms, channel, attributes, status_code, status_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );

  insertSpan.run(
    TRACE_1,
    'db',
    'root',
    'db.query',
    150,
    400,
    'api',
    '{"db.system":"postgres"}',
    2,
    'connection refused',
  );
  insertSpan.run(TRACE_1, 'root', null, 'HTTP GET /users', 100, 500, 'api', '{}', 0, null);
  insertSpan.run(
    TRACE_2,
    'checkout',
    null,
    'HTTP POST /orders',
    600,
    700,
    'checkout',
    null,
    null,
    null,
  );

  const insertMetric = db.prepare(
    'INSERT INTO metrics (name, description, unit, type, channel, time_unix_nano, value, attributes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );

  insertMetric.run(
    'http.requests',
    'Requests served',
    '1',
    'sum',
    'api',
    1000,
    1,
    '{"route":"/users"}',
  );
  insertMetric.run(
    'http.requests',
    'Requests served',
    '1',
    'sum',
    'api',
    2000,
    2,
    '{"route":"/users"}',
  );
  insertMetric.run(
    'http.requests',
    'Requests served',
    '1',
    'sum',
    'api',
    3000,
    3,
    '{"route":"/users"}',
  );
  insertMetric.run('queue.depth', null, null, 'gauge', 'billing', 1500, 7, null);

  db.close();
}

function logCount(): number {
  const db = new Database(dbPath, { readonly: true });

  try {
    return db.prepare<{ n: number }, []>('SELECT COUNT(*) AS n FROM logs').get()?.n ?? 0;
  } finally {
    db.close();
  }
}

async function textOf(
  path: string,
  name: string,
  args: Parameters<typeof callTool>[2],
): Promise<string> {
  const result = await callTool(new SqliteSource(path), name, args);

  return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

beforeAll(() => {
  createFixture(dbPath);
});

afterAll(() => {
  rmSync(testDir, { recursive: true, force: true });
});

describe('search_logs', () => {
  it('returns every log newest first and decodes rows', async () => {
    const result = await runTool(new SqliteSource(dbPath), 'search_logs', {});

    expect(result).toMatchObject([
      { id: 'l4' },
      { id: 'l3' },
      { id: 'l2' },
      { id: 'l1' },
      { id: 'l5' },
    ]);
    expect(result).toContainEqual({
      id: 'l2',
      level: 50,
      levelLabel: 'error',
      time: 2000,
      msg: 'Database connection refused',
      namespace: null,
      channel: 'api',
      data: { code: 'ECONNREFUSED' },
      traceId: TRACE_1,
      spanId: 'db',
    });

    // A NULL data column decodes to an empty object
    expect(result).toContainEqual(
      expect.objectContaining({ id: 'l4', data: {}, traceId: undefined }),
    );
  });

  it('filters by channel', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_logs', { channel: 'worker' }),
    ).toMatchObject([{ id: 'l4' }, { id: 'l3' }]);
  });

  it('treats level as a minimum and falls back to info for an unknown level', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'search_logs', { level: 'warn' })).toMatchObject(
      [{ id: 'l4' }, { id: 'l3' }, { id: 'l2' }],
    );
    expect(
      await runTool(new SqliteSource(dbPath), 'search_logs', { level: 'bogus' }),
    ).toMatchObject([{ id: 'l4' }, { id: 'l3' }, { id: 'l2' }, { id: 'l1' }]);
  });

  it('matches query text against msg and data', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_logs', { query: 'memory' }),
    ).toMatchObject([{ id: 'l4' }]);
    expect(
      await runTool(new SqliteSource(dbPath), 'search_logs', { query: 'users' }),
    ).toMatchObject([{ id: 'l3' }]);
  });

  it('treats a long hex query as a traceId', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_logs', { query: TRACE_1 }),
    ).toMatchObject([{ id: 'l2' }, { id: 'l5' }]);
  });

  it('searches short hex queries as plain text', async () => {
    // "dead" is hex but too short to be a traceId
    expect(await runTool(new SqliteSource(dbPath), 'search_logs', { query: 'dead' })).toEqual([]);
  });

  it('filters by traceId and channel together', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_logs', {
        traceId: TRACE_1,
        channel: 'api',
        level: 'error',
      }),
    ).toMatchObject([{ id: 'l2' }]);
  });

  it('honours limit', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'search_logs', { limit: 2 })).toMatchObject([
      { id: 'l4' },
      { id: 'l3' },
    ]);
  });
});

describe('get_trace', () => {
  it('returns spans by start time and logs by time', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'get_trace', { traceId: TRACE_1 })).toEqual({
      spans: [
        {
          traceId: TRACE_1,
          spanId: 'root',
          parentSpanId: undefined,
          name: 'HTTP GET /users',
          startTimeMs: 100,
          endTimeMs: 500,
          channel: 'api',
          attributes: {},
          statusCode: 0,
          statusMessage: undefined,
        },
        {
          traceId: TRACE_1,
          spanId: 'db',
          parentSpanId: 'root',
          name: 'db.query',
          startTimeMs: 150,
          endTimeMs: 400,
          channel: 'api',
          attributes: { 'db.system': 'postgres' },
          statusCode: 2,
          statusMessage: 'connection refused',
        },
      ],
      logs: [expect.objectContaining({ id: 'l5' }), expect.objectContaining({ id: 'l2' })],
    });
  });

  it('returns nothing for an unknown traceId', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'get_trace', { traceId: 'ffff' })).toEqual({
      spans: [],
      logs: [],
    });
  });
});

describe('search_spans', () => {
  it('returns spans newest first', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'search_spans', {})).toMatchObject([
      { spanId: 'checkout' },
      { spanId: 'db' },
      { spanId: 'root' },
    ]);
  });

  it('matches part of the span name', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'search_spans', { name: 'HTTP' })).toMatchObject(
      [{ spanId: 'checkout' }, { spanId: 'root' }],
    );
  });

  it('filters by channel and limit', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_spans', { channel: 'api', limit: 1 }),
    ).toMatchObject([{ spanId: 'db' }]);
  });

  it('returns only error spans with errorOnly', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_spans', { errorOnly: true }),
    ).toMatchObject([{ spanId: 'db', statusCode: 2 }]);
  });

  it('decodes a span without attributes or status', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_spans', { channel: 'checkout' }),
    ).toEqual([
      {
        traceId: TRACE_2,
        spanId: 'checkout',
        parentSpanId: undefined,
        name: 'HTTP POST /orders',
        startTimeMs: 600,
        endTimeMs: 700,
        channel: 'checkout',
        attributes: {},
        statusCode: undefined,
        statusMessage: undefined,
      },
    ]);
  });
});

describe('list_metrics', () => {
  it('lists each distinct metric once', async () => {
    const result = await runTool(new SqliteSource(dbPath), 'list_metrics', {});

    expect(result).toHaveLength(2);
    expect(result).toContainEqual({
      name: 'http.requests',
      type: 'sum',
      unit: '1',
      channel: 'api',
    });
    expect(result).toContainEqual({
      name: 'queue.depth',
      type: 'gauge',
      unit: null,
      channel: 'billing',
    });
  });

  it('filters by channel', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'list_metrics', { channel: 'billing' })).toEqual(
      [{ name: 'queue.depth', type: 'gauge', unit: null, channel: 'billing' }],
    );
  });
});

describe('get_metric_data', () => {
  it('returns points newest first with limit', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'get_metric_data', {
        name: 'http.requests',
        limit: 2,
      }),
    ).toEqual([
      {
        name: 'http.requests',
        description: 'Requests served',
        unit: '1',
        type: 'sum',
        channel: 'api',
        timeUnixNano: 3000,
        value: 3,
        attributes: { route: '/users' },
      },
      {
        name: 'http.requests',
        description: 'Requests served',
        unit: '1',
        type: 'sum',
        channel: 'api',
        timeUnixNano: 2000,
        value: 2,
        attributes: { route: '/users' },
      },
    ]);
  });

  it('filters by channel and decodes empty columns', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'get_metric_data', {
        name: 'http.requests',
        channel: 'billing',
      }),
    ).toEqual([]);
    expect(
      await runTool(new SqliteSource(dbPath), 'get_metric_data', {
        name: 'queue.depth',
        channel: 'billing',
      }),
    ).toEqual([
      {
        name: 'queue.depth',
        description: undefined,
        unit: undefined,
        type: 'gauge',
        channel: 'billing',
        timeUnixNano: 1500,
        value: 7,
        attributes: {},
      },
    ]);
  });
});

describe('get_channels', () => {
  it('unions channels across logs, traces and metrics', async () => {
    const result = await runTool(new SqliteSource(dbPath), 'get_channels', {});

    expect(result).toHaveLength(4);
    expect(result).toEqual(
      expect.arrayContaining([
        { channel: 'api' },
        { channel: 'worker' },
        { channel: 'checkout' },
        { channel: 'billing' },
      ]),
    );
  });
});

describe('analyze_error', () => {
  it('collects and dedupes logs matching the error keywords', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'analyze_error', {
        error: 'Error: Database connection refused (ECONNREFUSED)',
      }),
    ).toEqual({
      relatedLogs: [expect.objectContaining({ id: 'l2' }), expect.objectContaining({ id: 'l5' })],
      summary: 'Found 2 logs for keywords Error, Database, connection, refused, ECONNREFUSED',
    });
  });

  it('restricts the search to a channel', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'analyze_error', {
        error: 'connection refused',
        channel: 'worker',
      }),
    ).toEqual({
      relatedLogs: [],
      summary: 'Found 0 logs for keywords connection, refused',
    });
  });
});

describe('query_sql', () => {
  it('runs a SELECT', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'query_sql', {
        sql: "SELECT id, level FROM logs WHERE channel = 'worker' ORDER BY id",
      }),
    ).toEqual({
      rows: [
        { id: 'l3', level: 40 },
        { id: 'l4', level: 60 },
      ],
      truncated: false,
    });
  });

  it(`stops at ${MAX_SQL_ROWS} rows`, async () => {
    const series = (count: number) =>
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT ${count}) SELECT x FROM n`;

    expect(
      await runTool(new SqliteSource(dbPath), 'query_sql', { sql: series(MAX_SQL_ROWS) }),
    ).toMatchObject({
      truncated: false,
    });
    expect(
      await runTool(new SqliteSource(dbPath), 'query_sql', { sql: series(MAX_SQL_ROWS + 100) }),
    ).toMatchObject({
      truncated: true,
    });
    expect(
      await runTool(new SqliteSource(dbPath), 'query_sql', { sql: series(MAX_SQL_ROWS + 100) }),
    ).toHaveProperty('rows.length', MAX_SQL_ROWS);
  });

  it.each([
    ['PRAGMA', 'PRAGMA table_info(logs)'],
    ['PRAGMA write', '  pragma user_version = 7'],
    ['ATTACH', `ATTACH DATABASE '${join(testDir, 'other.db')}' AS other`],
    ['DETACH', 'DETACH DATABASE main'],
    ['DELETE', 'DELETE FROM logs'],
    ['UPDATE', "UPDATE logs SET msg = 'x'"],
    ['DROP', 'DROP TABLE logs'],
    ['CREATE', 'CREATE TABLE scratch (a)'],
    ['DELETE ... RETURNING', 'DELETE FROM logs RETURNING id'],
    [
      'WITH ... DELETE ... RETURNING',
      'WITH doomed AS (SELECT id FROM logs) DELETE FROM logs WHERE id IN doomed RETURNING id',
    ],
    [
      'INSERT ... RETURNING',
      "INSERT INTO logs (id, level, level_label, time) VALUES ('x', 30, 'info', 1) RETURNING id",
    ],
  ])('refuses %s', async (_label, sql) => {
    await expect(runTool(new SqliteSource(dbPath), 'query_sql', { sql })).rejects.toThrow(
      READ_ONLY_ONLY,
    );
    expect(await callTool(new SqliteSource(dbPath), 'query_sql', { sql })).toEqual({
      content: [{ type: 'text', text: `Error executing query_sql: ${READ_ONLY_ONLY}` }],
      isError: true,
    });
  });

  it('leaves the data intact after refused writes', async () => {
    expect(logCount()).toBe(5);
    expect(
      await runTool(new SqliteSource(dbPath), 'query_sql', {
        sql: "SELECT name FROM sqlite_master WHERE name = 'scratch'",
      }),
    ).toEqual({ rows: [], truncated: false });
  });

  it('reports other SQL errors as they are', async () => {
    const result = await callTool(new SqliteSource(dbPath), 'query_sql', {
      sql: 'SELECT * FROM nowhere',
    });

    expect(result.isError).toBe(true);
    expect(await textOf(dbPath, 'query_sql', { sql: 'SELECT * FROM nowhere' })).toContain(
      'no such table: nowhere',
    );
  });
});

describe('argument decoding', () => {
  it('ignores arguments of the wrong type', async () => {
    expect(
      await runTool(new SqliteSource(dbPath), 'search_logs', {
        channel: 42,
        level: 5,
        limit: '1',
        query: true,
      }),
    ).toHaveLength(5);
    expect(
      await runTool(new SqliteSource(dbPath), 'search_spans', { errorOnly: 'yes', name: 7 }),
    ).toHaveLength(3);
    expect(
      await runTool(new SqliteSource(dbPath), 'list_metrics', { channel: ['billing'] }),
    ).toHaveLength(2);
  });

  it('treats a missing or mistyped required string as empty', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'get_trace', { traceId: 123 })).toEqual({
      spans: [],
      logs: [],
    });
    expect(await runTool(new SqliteSource(dbPath), 'get_metric_data', {})).toEqual([]);
    expect(await runTool(new SqliteSource(dbPath), 'analyze_error', { error: null })).toEqual({
      relatedLogs: [],
      summary: 'Found 0 logs for keywords ',
    });
    await expect(runTool(new SqliteSource(dbPath), 'query_sql', {})).rejects.toThrow(
      'Invalid SQL statement',
    );
  });
});

describe('callTool', () => {
  it('renders the result as pretty JSON text', async () => {
    expect(await callTool(new SqliteSource(dbPath), 'get_channels', {})).toEqual({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            await runTool(new SqliteSource(dbPath), 'get_channels', {}),
            null,
            2,
          ),
        },
      ],
    });
  });

  it('reports an unknown tool', async () => {
    expect(await runTool(new SqliteSource(dbPath), 'nope', {})).toBeUndefined();
    expect(await callTool(new SqliteSource(dbPath), 'nope', {})).toEqual({
      content: [{ type: 'text', text: 'Unknown tool: nope' }],
      isError: true,
    });
  });

  it('reports a missing database without opening it', async () => {
    expect(await callTool(new SqliteSource(missingPath), 'search_logs', {})).toEqual({
      content: [{ type: 'text', text: `Database not found at ${missingPath}.` }],
    });
    expect(await runTool(new SqliteSource(missingPath), 'search_logs', {})).toEqual([]);
    expect(await runTool(new SqliteSource(missingPath), 'query_sql', { sql: 'SELECT 1' })).toEqual({
      rows: [],
      truncated: false,
    });
  });

  it('truncates an oversized response', async () => {
    const text = await textOf(dbPath, 'query_sql', {
      sql: `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT ${MAX_SQL_ROWS}) SELECT hex(zeroblob(200)) AS pad FROM n`,
    });

    expect(text).toEndWith(
      '... [truncated: response exceeded 100000 characters; narrow the query or lower the limit]',
    );
    expect(text.length).toBeLessThan(100_200);
  });
});
