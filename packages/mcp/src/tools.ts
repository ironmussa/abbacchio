/**
 * Data access and tool dispatch for the Abbacchio MCP server.
 *
 * Every tool takes the source of its rows, so tests can point it at a fixture.
 */

import type { CallToolRequest, CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { RowSource, SqlParam, SqlResult } from './source.js';

// Types
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

interface JsonObject {
  [key: string]: JsonValue;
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
  start_time_ms: number;
  end_time_ms: number;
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

// Tool output is fed straight into the model's context; cap it.
const MAX_RESPONSE_CHARS = 100_000;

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
    startTimeMs: row.start_time_ms,
    endTimeMs: row.end_time_ms,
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

async function searchLogs(source: RowSource, params: SearchLogsParams): Promise<LogEntry[]> {
  let sql = 'SELECT * FROM logs WHERE 1=1';
  const sqlParams: SqlParam[] = [];

  if (params.channel) {
    sql += ' AND channel = ?';
    sqlParams.push(params.channel);
  }

  if (params.traceId) {
    sql += ' AND trace_id = ?';
    sqlParams.push(params.traceId);
  }

  if (params.level) {
    sql += ' AND level >= ?';
    sqlParams.push(LEVEL_THRESHOLDS.get(params.level) || 30);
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

  return (await source.all<LogRow>(sql, sqlParams)).map(rowToLogEntry);
}

interface TraceResult {
  spans: SpanEntry[];
  logs: LogEntry[];
}

async function getTrace(source: RowSource, traceId: string): Promise<TraceResult> {
  const spans = (
    await source.all<SpanRow>('SELECT * FROM traces WHERE trace_id = ? ORDER BY start_time_ms', [
      traceId,
    ])
  ).map(rowToSpanEntry);

  const logs = (
    await source.all<LogRow>('SELECT * FROM logs WHERE trace_id = ? ORDER BY time', [traceId])
  ).map(rowToLogEntry);

  return { spans, logs };
}

async function searchSpans(source: RowSource, params: SearchSpansParams): Promise<SpanEntry[]> {
  let sql = 'SELECT * FROM traces WHERE 1=1';
  const sqlParams: SqlParam[] = [];

  if (params.name) {
    sql += ' AND name LIKE ?';
    sqlParams.push(`%${params.name}%`);
  }

  if (params.channel) {
    sql += ' AND channel = ?';
    sqlParams.push(params.channel);
  }

  if (params.errorOnly) {
    sql += ' AND status_code = 2';
  } // 2 = Error in OTLP

  sql += ' ORDER BY start_time_ms DESC LIMIT ?';
  sqlParams.push(params.limit || 50);

  return (await source.all<SpanRow>(sql, sqlParams)).map(rowToSpanEntry);
}

async function listMetrics(source: RowSource, channel?: string): Promise<MetricSummary[]> {
  const sql = 'SELECT DISTINCT name, type, unit, channel FROM metrics';

  if (channel) return source.all<MetricSummary>(sql + ' WHERE channel = ?', [channel]);

  return source.all<MetricSummary>(sql);
}

async function getMetricData(
  source: RowSource,
  name: string,
  channel?: string,
  limit = 100,
): Promise<MetricEntry[]> {
  let sql = 'SELECT * FROM metrics WHERE name = ?';
  const params: SqlParam[] = [name];

  if (channel) {
    sql += ' AND channel = ?';
    params.push(channel);
  }

  sql += ' ORDER BY time_unix_nano DESC LIMIT ?';
  params.push(limit);

  return (await source.all<MetricRow>(sql, params)).map(rowToMetricEntry);
}

async function getChannels(source: RowSource): Promise<ChannelRow[]> {
  return source.all<ChannelRow>(
    'SELECT channel FROM logs UNION SELECT channel FROM traces UNION SELECT channel FROM metrics',
  );
}

interface ErrorAnalysis {
  relatedLogs: LogEntry[];
  summary: string;
}

async function analyzeError(
  source: RowSource,
  error: string,
  channel?: string,
): Promise<ErrorAnalysis> {
  const keywords = error
    .split(/[\s\n:,()[\]{}]+/)
    .filter((w) => w.length > 3)
    .slice(0, 5);

  const logs: LogEntry[] = [];

  for (const kw of keywords) {
    logs.push(...(await searchLogs(source, { query: kw, channel, limit: 10 })));
  }

  const seen = new Set<string>();

  const dedupedLogs = logs
    .filter((l) => (seen.has(l.id) ? false : seen.add(l.id)))
    .sort((a, b) => b.time - a.time);

  return {
    relatedLogs: dedupedLogs.slice(0, 20),
    summary: `Found ${dedupedLogs.length} logs for keywords ${keywords.join(', ')}`,
  };
}

// Tool arguments arrive as untyped JSON; decode each one by name
export type ToolArguments = NonNullable<CallToolRequest['params']['arguments']>;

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
export async function runTool(
  source: RowSource,
  name: string,
  args: ToolArguments,
): Promise<ToolResult | undefined> {
  switch (name) {
    case 'search_logs':
      return searchLogs(source, {
        query: stringArg(args, 'query'),
        channel: stringArg(args, 'channel'),
        level: stringArg(args, 'level'),
        traceId: stringArg(args, 'traceId'),
        limit: numberArg(args, 'limit'),
      });
    case 'get_trace':
      return getTrace(source, stringArg(args, 'traceId') ?? '');
    case 'search_spans':
      return searchSpans(source, {
        name: stringArg(args, 'name'),
        channel: stringArg(args, 'channel'),
        errorOnly: args.errorOnly === true,
        limit: numberArg(args, 'limit'),
      });
    case 'list_metrics':
      return listMetrics(source, stringArg(args, 'channel'));
    case 'get_metric_data':
      return getMetricData(
        source,
        stringArg(args, 'name') ?? '',
        stringArg(args, 'channel'),
        numberArg(args, 'limit'),
      );
    case 'query_sql':
      return source.query(stringArg(args, 'sql') ?? '');
    case 'get_channels':
      return getChannels(source);
    case 'analyze_error':
      return analyzeError(source, stringArg(args, 'error') ?? '', stringArg(args, 'channel'));
    default:
      return undefined;
  }
}

/** Run a tool call against a source and render the MCP response. */
export async function callTool(
  source: RowSource,
  name: string,
  args: ToolArguments,
): Promise<CallToolResult> {
  const problem = source.problem();

  if (problem) return { content: [{ type: 'text', text: problem }] };

  try {
    const result = await runTool(source, name, args);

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

    return {
      content: [{ type: 'text', text: `Error executing ${name}: ${message}` }],
      isError: true,
    };
  }
}
