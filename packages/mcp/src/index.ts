#!/usr/bin/env node
/**
 * Abbacchio MCP Server
 *
 * Enables Claude Code to search and analyze logs, metrics, and traces stored by Abbacchio.
 * Reads from SQLite database (default ~/.abbacchio/logs.db or SQLITE_PATH).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import Database from 'better-sqlite3';
import { homedir } from 'os';
import { join } from 'path';
import { existsSync } from 'fs';

// Database path
const DEFAULT_DB_PATH = join(homedir(), '.abbacchio', 'logs.db');
const DB_PATH = process.env.SQLITE_PATH || DEFAULT_DB_PATH;

// HTTP API used by tools that need server-side computation (compare_runs, list_versions)
const API_URL = (process.env.ABBACCHIO_URL || 'http://localhost:4000').replace(/\/+$/, '');
const API_KEY = process.env.ABBACCHIO_API_KEY || process.env.API_KEY;

// Types
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

interface JsonObject {
  [key: string]: JsonValue;
}

/** A value SQLite hands back for a column. */
type SqlValue = string | number | bigint | Buffer | null;

interface SqlRow {
  [column: string]: SqlValue;
}

// Rows as stored by the Abbacchio API (packages/api/src/lib/database.ts)
interface LogRow {
  id: string;
  level: number;
  level_label: string;
  time: number;
  msg: string;
  namespace: string | null;
  channel: string;
  data: string | null;
  trace_id: string | null;
  span_id: string | null;
}

interface SpanRow {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  name: string;
  start_time_unix_nano: string | number | null;
  end_time_unix_nano: string | number | null;
  channel: string;
  attributes: string | null;
  status_code: number | null;
  status_message: string | null;
}

interface MetricRow {
  name: string;
  description: string | null;
  unit: string | null;
  type: string;
  channel: string;
  time_unix_nano: string | number;
  value: number;
  attributes: string | null;
}

interface MetricSummary {
  name: string;
  type: string;
  unit: string | null;
  channel: string;
}

interface ChannelRow {
  channel: string;
}

interface LogEntry {
  id: string;
  level: number;
  levelLabel: string;
  time: number;
  msg: string;
  namespace: string | null;
  channel: string;
  data: JsonObject;
  traceId?: string;
  spanId?: string;
}

interface SpanEntry {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  channel: string;
  attributes: JsonObject;
  statusCode?: number;
  statusMessage?: string;
}

interface MetricEntry {
  name: string;
  description?: string;
  unit?: string;
  type: string;
  channel: string;
  timeUnixNano: number;
  value: number;
  attributes: JsonObject;
}

const MAX_SQL_ROWS = 500;

// Tool output is fed straight into the model's context; cap it.
const MAX_RESPONSE_CHARS = 100_000;

// Database helper
function getDatabase(): Database.Database | null {
  if (!existsSync(DB_PATH)) {
    return null;
  }

  return new Database(DB_PATH, { readonly: true });
}

function rowToLogEntry(row: LogRow): LogEntry {
  return {
    id: row.id,
    level: row.level,
    levelLabel: row.level_label,
    time: row.time,
    msg: row.msg,
    namespace: row.namespace,
    channel: row.channel,
    data: JSON.parse(row.data || '{}'),
    traceId: row.trace_id || undefined,
    spanId: row.span_id || undefined,
  };
}

function rowToSpanEntry(row: SpanRow): SpanEntry {
  return {
    traceId: row.trace_id,
    spanId: row.span_id,
    parentSpanId: row.parent_span_id || undefined,
    name: row.name,
    // The API server stores milliseconds; older databases stored nanoseconds.
    startTimeMs: row.start_time_ms !== undefined
      ? Number(row.start_time_ms)
      : Math.floor(Number(BigInt(String(row.start_time_unix_nano || '0')) / 1_000_000n)),
    endTimeMs: row.end_time_ms !== undefined
      ? Number(row.end_time_ms)
      : Math.floor(Number(BigInt(String(row.end_time_unix_nano || '0')) / 1_000_000n)),
    // Exact fractional duration when the API server stored it.
    durationMs: row.duration_ms ?? (row.end_time_ms !== undefined
      ? Number(row.end_time_ms) - Number(row.start_time_ms)
      : Number(BigInt(String(row.end_time_unix_nano || '0')) - BigInt(String(row.start_time_unix_nano || '0'))) / 1_000_000),
    channel: row.channel,
    attributes: JSON.parse(row.attributes || '{}'),
    statusCode: row.status_code !== null ? row.status_code : undefined,
    statusMessage: row.status_message || undefined,
  };
}

function rowToMetricEntry(row: MetricRow): MetricEntry {
  return {
    name: row.name,
    description: row.description || undefined,
    unit: row.unit || undefined,
    type: row.type,
    channel: row.channel,
    timeUnixNano: Number(row.time_unix_nano),
    value: row.value,
    attributes: JSON.parse(row.attributes || '{}'),
  };
}

// Tool definitions
const tools: Tool[] = [
  {
    name: 'search_logs',
    description: 'Search logs with text query and filters (including trace correlation).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search for or traceId' },
        channel: { type: 'string' },
        level: { type: 'string', enum: ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] },
        traceId: { type: 'string', description: 'Filter by specific traceId' },
        limit: { type: 'number', default: 50 },
      },
    },
  },
  {
    name: 'get_trace',
    description: 'Get all spans and logs associated with a specific traceId. Use this for root-cause analysis.',
    inputSchema: {
      type: 'object',
      properties: {
        traceId: { type: 'string', description: 'The hex string traceId' },
      },
      required: ['traceId'],
    },
  },
  {
    name: 'search_spans',
    description: 'Search for spans (traces) by name, channel, or status.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Span name (e.g. HTTP GET /users)' },
        channel: { type: 'string' },
        errorOnly: { type: 'boolean', description: 'Only return spans with error status' },
        limit: { type: 'number', default: 50 },
      },
    },
  },
  {
    name: 'list_metrics',
    description: 'List available metric names and their types.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
      },
    },
  },
  {
    name: 'get_metric_data',
    description: 'Get time-series data for a specific metric.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Metric name' },
        channel: { type: 'string' },
        limit: { type: 'number', default: 100 },
      },
      required: ['name'],
    },
  },
  {
    name: 'query_sql',
    description: 'Execute arbitrary read-only SQL queries on the Abbacchio database. Use this for advanced correlation or reporting.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: `The SQL SELECT statement to execute (at most ${MAX_SQL_ROWS} rows are returned)` },
      },
      required: ['sql'],
    },
  },
  {
    name: 'get_channels',
    description: 'List all available log/trace/metric channels.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_versions',
    description: 'List the service.version values seen per channel (with span/metric/log counts). Use before compare_runs to pick a baseline and a candidate. Requires the Abbacchio API (ABBACCHIO_URL).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
      },
    },
  },
  {
    name: 'compare_runs',
    description: 'Compare a span (durations) or metric between two runs — e.g. a baseline version and a candidate version — and report mean/p50/p90/p95/p99 deltas plus a verdict (regression, improvement, no_change, insufficient_data). Runs are selected by service.version, channel and/or epoch-ms time range. Requires the Abbacchio API (ABBACCHIO_URL).',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['span', 'metric'], description: 'span = durations of spans named `name`; metric = data points of metric `name`' },
        name: { type: 'string', description: 'Exact span or metric name' },
        channel: { type: 'string', description: 'Channel applied to both runs' },
        baselineVersion: { type: 'string' },
        candidateVersion: { type: 'string' },
        baselineChannel: { type: 'string' },
        candidateChannel: { type: 'string' },
        baselineSince: { type: 'number' },
        baselineUntil: { type: 'number' },
        candidateSince: { type: 'number' },
        candidateUntil: { type: 'number' },
        stat: { type: 'string', enum: ['mean', 'p50', 'p90', 'p95', 'p99', 'max'], default: 'p95' },
        threshold: { type: 'number', description: 'Percent change that counts as a difference', default: 10 },
        direction: { type: 'string', enum: ['lower', 'higher'], description: 'Which direction is better', default: 'lower' },
        minSamples: { type: 'number', default: 5 },
      },
      required: ['source', 'name'],
    },
  },
  {
    name: 'analyze_error',
    description: 'Search for logs related to an error message and provide context.',
    inputSchema: {
      type: 'object',
      properties: {
        error: { type: 'string' },
        channel: { type: 'string' },
      },
      required: ['error'],
    },
  },
];

// Handlers
interface SearchLogsParams {
  query?: string;
  channel?: string;
  level?: string;
  traceId?: string;
  limit?: number;
}

interface SearchSpansParams {
  name?: string;
  channel?: string;
  errorOnly?: boolean;
  limit?: number;
}

const LEVEL_THRESHOLDS = new Map<string, number>([
  ['trace', 10],
  ['debug', 20],
  ['info', 30],
  ['warn', 40],
  ['error', 50],
  ['fatal', 60],
]);

function searchLogs(params: SearchLogsParams): LogEntry[] {
  const db = getDatabase();

  if (!db) return [];

  try {
    let sql = 'SELECT * FROM logs WHERE 1=1';
    const sqlParams: (string | number)[] = [];

    if (params.channel) { sql += ' AND channel = ?'; sqlParams.push(params.channel); }

    if (params.traceId) { sql += ' AND trace_id = ?'; sqlParams.push(params.traceId); }

    if (params.level) {
      sql += ' AND level >= ?'; sqlParams.push(LEVEL_THRESHOLDS.get(params.level) || 30);
    }

    if (params.query) {
      if (params.query.length > 16 && /^[0-9a-fA-F]+$/.test(params.query)) {
        sql += ' AND (trace_id = ? OR msg LIKE ?)';
        sqlParams.push(params.query, `%${params.query}%`);
      } else {
        sql += ' AND (msg LIKE ? OR data LIKE ?)';
        sqlParams.push(`%${params.query}%`, `%${params.query}%`);
      }
    }

    sql += ' ORDER BY time DESC LIMIT ?';
    sqlParams.push(params.limit || 50);

    return db.prepare<(string | number)[], LogRow>(sql).all(...sqlParams).map(rowToLogEntry);
  } finally { db.close(); }
}

interface TraceResult {
  spans: SpanEntry[];
  logs: LogEntry[];
}

function getTrace(traceId: string): TraceResult {
  const db = getDatabase();

  if (!db) return { spans: [], logs: [] };

  try {
    const spans = db.prepare<[string], SpanRow>('SELECT * FROM traces WHERE trace_id = ? ORDER BY start_time_unix_nano').all(traceId).map(rowToSpanEntry);
    const logs = db.prepare<[string], LogRow>('SELECT * FROM logs WHERE trace_id = ? ORDER BY time').all(traceId).map(rowToLogEntry);

    return { spans, logs };
  } finally { db.close(); }
}

function searchSpans(params: SearchSpansParams): SpanEntry[] {
  const db = getDatabase();

  if (!db) return [];

  try {
    let sql = 'SELECT * FROM traces WHERE 1=1';
    const sqlParams: (string | number)[] = [];

    if (params.name) { sql += ' AND name LIKE ?'; sqlParams.push(`%${params.name}%`); }

    if (params.channel) { sql += ' AND channel = ?'; sqlParams.push(params.channel); }

    if (params.errorOnly) { sql += ' AND status_code = 2'; } // 2 = Error in OTLP

    sql += ` ORDER BY ${spanTimeColumn(db)} DESC LIMIT ?`;
    sqlParams.push(params.limit || 50);

    return db.prepare<(string | number)[], SpanRow>(sql).all(...sqlParams).map(rowToSpanEntry);
  } finally { db.close(); }
}

function listMetrics(channel?: string): MetricSummary[] {
  const db = getDatabase();

  if (!db) return [];

  try {
    let sql = 'SELECT DISTINCT name, type, unit, channel FROM metrics';

    if (channel) return db.prepare<[string], MetricSummary>(sql + ' WHERE channel = ?').all(channel);

    return db.prepare<[], MetricSummary>(sql).all();
  } finally { db.close(); }
}

function getMetricData(name: string, channel?: string, limit = 100): MetricEntry[] {
  const db = getDatabase();

  if (!db) return [];

  try {
    let sql = 'SELECT * FROM metrics WHERE name = ?';
    const params: (string | number)[] = [name];

    if (channel) { sql += ' AND channel = ?'; params.push(channel); }

    sql += ' ORDER BY time_unix_nano DESC LIMIT ?';
    params.push(limit);

    return db.prepare<(string | number)[], MetricRow>(sql).all(...params).map(rowToMetricEntry);
  } finally { db.close(); }
}

interface SqlResult {
  rows: SqlRow[];
  truncated: boolean;
}

function querySql(sql: string): SqlResult {
  const db = getDatabase();

  if (!db) return { rows: [], truncated: false };

  try {
    // Ask SQLite itself rather than trusting a keyword prefix: `readonly` is
    // false for anything that writes (incl. WITH ... DELETE and mutating
    // PRAGMAs), and `reader` is false for statements that return no rows.
    // PRAGMA/ATTACH/DETACH are refused outright as they act on the connection.
    const stmt = db.prepare<[], SqlRow>(sql);

    if (/^\s*(PRAGMA|ATTACH|DETACH)\b/i.test(sql) || !stmt.readonly || !stmt.reader) {
      throw new Error('Only read-only SELECT queries are allowed.');
    }

    const rows: SqlRow[] = [];

    for (const row of stmt.iterate()) {
      if (rows.length === MAX_SQL_ROWS) return { rows, truncated: true };
      rows.push(row);
    }

    return { rows, truncated: false };
  } finally { db.close(); }
}

function getChannels(): ChannelRow[] {
  const db = getDatabase();

  if (!db) return [];

  try {
    const channelsOf = (table: string) => db.prepare<[], ChannelRow>(`SELECT DISTINCT channel FROM ${table}`).all();
    const all = new Set(['logs', 'traces', 'metrics'].flatMap(channelsOf).map(r => r.channel));

    return Array.from(all).map(channel => ({ channel }));
  } finally { db.close(); }
}

interface ErrorAnalysis {
  relatedLogs: LogEntry[];
  summary: string;
}

function analyzeError(error: string, channel?: string): ErrorAnalysis {
  const keywords = error.split(/[\s\n:,()[\]{}]+/).filter(w => w.length > 3).slice(0, 5);
  const logs: LogEntry[] = [];

  for (const kw of keywords) {
    logs.push(...searchLogs({ query: kw, channel, limit: 10 }));
  }

  const seen = new Set<string>();
  const dedupedLogs = logs.filter(l => seen.has(l.id) ? false : seen.add(l.id)).sort((a, b) => b.time - a.time);

  return { relatedLogs: dedupedLogs.slice(0, 20), summary: `Found ${dedupedLogs.length} logs for keywords ${keywords.join(', ')}` };
}

// Tool arguments arrive as untyped JSON; decode each one by name
type ToolArguments = NonNullable<CallToolRequest['params']['arguments']>;

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

function stringArg(args: ToolArguments, key: string): string | undefined {
  const value = args[key];

  return isString(value) ? value : undefined;
}

function numberArg(args: ToolArguments, key: string): number | undefined {
  const value = args[key];

  return isNumber(value) ? value : undefined;
}

type ToolResult =
  | LogEntry[]
  | SpanEntry[]
  | MetricSummary[]
  | MetricEntry[]
  | ChannelRow[]
  | SqlResult
  | ErrorAnalysis
  | TraceResult;

/** Run a tool by name; undefined for an unknown tool. */
function runTool(name: string, args: ToolArguments): ToolResult | undefined {
  switch (name) {
    case 'search_logs':
      return searchLogs({
        query: stringArg(args, 'query'),
        channel: stringArg(args, 'channel'),
        level: stringArg(args, 'level'),
        traceId: stringArg(args, 'traceId'),
        limit: numberArg(args, 'limit'),
      });
    case 'get_trace': return getTrace(stringArg(args, 'traceId') ?? '');
    case 'search_spans':
      return searchSpans({
        name: stringArg(args, 'name'),
        channel: stringArg(args, 'channel'),
        errorOnly: args.errorOnly === true,
        limit: numberArg(args, 'limit'),
      });
    case 'list_metrics': return listMetrics(stringArg(args, 'channel'));
    case 'get_metric_data': return getMetricData(stringArg(args, 'name') ?? '', stringArg(args, 'channel'), numberArg(args, 'limit'));
    case 'query_sql': return querySql(stringArg(args, 'sql') ?? '');
    case 'get_channels': return getChannels();
    case 'analyze_error': return analyzeError(stringArg(args, 'error') ?? '', stringArg(args, 'channel'));
    default: return undefined;
  }
}

// Server setup
const server = new Server({ name: 'abbacchio-otlp', version: '0.2.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (!existsSync(DB_PATH)) {
    return { content: [{ type: 'text', text: `Database not found at ${DB_PATH}.` }] };
  }

  try {
    const result = runTool(name, args ?? {});

    if (result === undefined) {
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }

    let text = JSON.stringify(result, null, 2);

    if (text.length > MAX_RESPONSE_CHARS) {
      text = `${text.slice(0, MAX_RESPONSE_CHARS)}\n... [truncated: response exceeded ${MAX_RESPONSE_CHARS} characters; narrow the query or lower the limit]`;
    }

    return { content: [{ type: 'text', text }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    return { content: [{ type: 'text', text: `Error executing ${name}: ${message}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Abbacchio OTLP MCP Server started');
  console.error(`Using database: ${DB_PATH}`);
}

main().catch(err => { console.error(err); process.exit(1); });
