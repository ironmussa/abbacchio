import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';

import { stillAllowed } from '../access/index.js';
import { isJsonObject, isString } from '../lib/guards.js';
import { getLogBuffer, DEFAULT_CHANNEL } from '../lib/log-buffer.js';
import { getMetricBuffer } from '../lib/metric-buffer.js';
import { getTraceBuffer } from '../lib/trace-buffer.js';
import { getValidatedBody } from '../middleware/validator.js';
import { getStore } from '../storage/index.js';
import type { IncomingLog, JsonValue, LogEntry } from '../types.js';

/**
 * Extract channel from request (header or query param)
 */
function getChannel(c: Context): string {
  return c.req.header('X-Channel') || c.req.query('channel') || DEFAULT_CHANNEL;
}

/**
 * Self-declared emitter identity carried on every ingest request.
 * `verified` is reserved for a future signing scheme and is always false today
 * (identity is self-asserted and can be spoofed by any client).
 */
export interface SourceIdentity {
  source?: string;
  instanceId?: string;
  verified: boolean;
}

/**
 * Extract the emitter identity from request headers (X-Source / X-Instance-Id).
 */
export function getSourceIdentity(c: Context): SourceIdentity {
  return {
    source: c.req.header('X-Source') || undefined,
    instanceId: c.req.header('X-Instance-Id') || undefined,
    verified: false,
  };
}

/**
 * Stamp the emitter identity onto each incoming log (mutates in place).
 * Header-supplied identity wins over any value already present on the log
 * (e.g. an OTLP resource attribute), so the transport's headers are authoritative.
 */
export function stampIdentity(logs: IncomingLog[], identity: SourceIdentity): void {
  for (const log of logs) {
    if (identity.source !== undefined) log.source = identity.source;

    if (identity.instanceId !== undefined) log.instanceId = identity.instanceId;
    log.sourceVerified = identity.verified;
  }
}

/**
 * POST /api/logs - Ingest logs (single or batch)
 * Channel can be specified via X-Channel header or ?channel query param
 */
export async function ingestLogs(c: Context) {
  const buffer = getLogBuffer();
  const channel = getChannel(c);

  // Use pre-validated body if available (from validator middleware)
  const raw: JsonValue = getValidatedBody(c) ?? (await c.req.json().catch(() => null));

  if (!isJsonObject(raw)) {
    return c.json({ error: 'Bad Request', message: 'Request body must be a JSON object' }, 400);
  }

  const store = getStore();
  const identity = getSourceIdentity(c);

  // Check if it's a batch request
  if (Array.isArray(raw.logs)) {
    // SAFETY: raw.logs is an array, and the validator middleware on this route
    // rejects any element that is not a JSON object. Every IncomingLog field is
    // optional, and normalizeLog falls back when level, source or instanceId
    // has the wrong type.
    const logs = raw.logs as IncomingLog[];
    stampIdentity(logs, identity);
    const entries = buffer.addBatch(logs, channel);
    store.insertLogs(entries);

    return c.json({ received: entries.length, channel }, 201);
  }

  // Single log
  // SAFETY: raw is a JSON object (checked above). Every IncomingLog field is
  // optional, and normalizeLog falls back when level, source or instanceId has
  // the wrong type.
  const log = raw as IncomingLog;
  stampIdentity([log], identity);
  const entry = buffer.add(log, channel);
  store.insertLogs([entry]);

  return c.json({ received: 1, channel }, 201);
}

/**
 * DELETE /api/logs - Clear logs
 * Query params:
 *   - channel: clear only specific channel (optional, default: clear all)
 */
export async function clearLogs(c: Context) {
  const buffer = getLogBuffer();
  const store = getStore();
  const channel = c.req.query('channel');
  buffer.clear(channel);
  await store.clear(channel || undefined);

  return c.json({ success: true, channel: channel || 'all' });
}

/**
 * GET /api/logs - Get buffered logs
 * Query params:
 *   - channel: filter by specific channel (optional, default: all channels)
 *   - afterId: return only logs after this ID (for forward polling)
 *   - beforeId: return only logs before this ID (for backward/older pagination)
 *   - limit: max number of logs to return (default: 1000 for initial, 500 for cursors)
 */
export async function getLogs(c: Context) {
  const query = parseLogQuery(c);

  if (query.afterId) return c.json(await logsAfter(query.afterId, query));

  if (query.beforeId) return c.json(await logsBefore(query.beforeId, query));

  return c.json(await initialLogs(query, c.req.query('search') || undefined));
}

interface LogQuery {
  channel?: string;
  afterId?: string;
  beforeId?: string;
  limit?: number;
  levels?: string[];
  namespaces?: string[];
}

function parseLogQuery(c: Context): LogQuery {
  const limitParam = c.req.query('limit');
  const levelsParam = c.req.query('levels');
  const namespacesParam = c.req.query('namespaces');

  return {
    channel: c.req.query('channel') || undefined,
    afterId: c.req.query('afterId'),
    beforeId: c.req.query('beforeId'),
    limit: limitParam ? Math.min(Math.max(parseInt(limitParam, 10), 1), 10_000) : undefined,
    levels: levelsParam ? levelsParam.split(',').filter(Boolean) : undefined,
    namespaces: namespacesParam ? namespacesParam.split(',').filter(Boolean) : undefined,
  };
}

/** Forward pagination (polling for newer logs). */
async function logsAfter(afterId: string, { channel, limit, levels, namespaces }: LogQuery) {
  // Skip in-memory buffer when server-side filters are active (buffer can't filter)
  if (!levels && !namespaces) {
    const logs = getLogBuffer().getSince(afterId, channel);

    if (logs !== null) {
      return { logs, count: logs.length, channel: channel || 'all' };
    }
  }

  const store = getStore();
  const dbLogs = await store.logsAfter(afterId, { channel, limit, levels, namespaces });

  return { logs: dbLogs, count: dbLogs.length, channel: channel || 'all' };
}

/** Backward pagination (loading older logs on scroll-up). */
async function logsBefore(beforeId: string, { channel, limit, levels, namespaces }: LogQuery) {
  const store = getStore();

  const { logs, hasMore } = await store.logsBefore(beforeId, {
    channel,
    limit,
    levels,
    namespaces,
  });

  return { logs, count: logs.length, hasMore, channel: channel || 'all' };
}

/** Initial load: fetch the NEWEST logs, returned in chronological order. */
async function initialLogs(
  { channel, limit, levels, namespaces }: LogQuery,
  search: string | undefined,
) {
  const store = getStore();

  const result = await store.queryLogs({
    channel,
    order: 'desc',
    limit: limit || 1000,
    levels,
    namespaces,
    search,
  });

  // Reverse to chronological order (oldest-to-newest) for display
  result.logs.reverse();

  return { logs: result.logs, count: result.count, total: result.total, channel: channel || 'all' };
}

/**
 * GET /api/logs/counts - Get level and namespace counts from the server
 * Query params:
 *   - channel: filter by channel (optional)
 */
export async function getLogCounts(c: Context) {
  const store = getStore();
  const channel = c.req.query('channel');
  const counts = await store.logCounts(channel || undefined);

  return c.json(counts);
}

/**
 * DELETE /api/channels - Delete a channel and all its data
 * Query params:
 *   - name: channel name to delete (required)
 */
export async function deleteChannel(c: Context) {
  const name = c.req.query('name');

  if (!name) {
    return c.json({ error: 'Missing "name" query parameter' }, 400);
  }

  if (name === DEFAULT_CHANNEL) {
    return c.json({ error: 'Cannot delete the default channel' }, 400);
  }

  const buffer = getLogBuffer();
  const store = getStore();

  buffer.deleteChannel(name);
  await store.deleteChannel(name);

  return c.json({ success: true, channel: name });
}

/**
 * GET /api/channels - Get list of available channels
 */
export async function getChannels(c: Context) {
  const buffer = getLogBuffer();
  const store = getStore();

  // Merge channels from in-memory buffer and SQLite
  const bufferChannels = buffer.getChannels();
  const dbChannels = await store.channels();
  const merged = [...new Set([...bufferChannels, ...dbChannels])].sort();

  return c.json({
    channels: merged,
  });
}

/**
 * GET /api/metrics - Get buffered metrics
 * Query params:
 *   - channel: filter by specific channel (optional, default: 'default')
 */
export function getMetrics(c: Context) {
  const metricBuffer = getMetricBuffer();
  const channel = c.req.query('channel') || DEFAULT_CHANNEL;
  const metrics = metricBuffer.getAll(channel);

  return c.json({
    metrics,
    count: metrics.length,
    channel,
  });
}

/**
 * GET /api/traces - Get buffered traces
 * Query params:
 *   - channel: filter by specific channel (optional, default: 'default')
 */
export function getTraces(c: Context) {
  const traceBuffer = getTraceBuffer();
  const channel = c.req.query('channel') || DEFAULT_CHANNEL;
  const traces = traceBuffer.getAll(channel);

  return c.json({
    traces,
    count: traces.length,
    channel,
  });
}

/**
 * GET /api/stats - Get server statistics
 */
export function getStats(c: Context) {
  const buffer = getLogBuffer();

  return c.json({
    channels: buffer.getStats(),
  });
}

/**
 * POST /api/sql - Execute SQL query against the database
 */
export async function executeSql(c: Context) {
  // SECURITY: Disable direct SQL execution in production unless explicitly enabled
  if (process.env.NODE_ENV === 'production' && process.env.ENABLE_SQL_ENDPOINT !== 'true') {
    return c.json(
      {
        error:
          'SQL endpoint is disabled in production by default. Set ENABLE_SQL_ENDPOINT=true to override.',
      },
      403,
    );
  }

  const store = getStore();

  try {
    const body = await c.req.json();
    const sql = body?.sql;

    if (!sql || !isString(sql)) {
      return c.json({ error: 'Missing "sql" field in request body' }, 400);
    }

    const result = await store.executeSql(sql);

    return c.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (process.env.NODE_ENV === 'production') {
      const safeMessages = new Set([
        'Only SELECT queries are allowed',
        'Only a single statement is allowed',
        'Query contains disallowed keyword',
      ]);

      const safe = safeMessages.has(message);

      return c.json({ error: safe ? message : 'Query execution failed' }, 400);
    }

    return c.json({ error: message }, 400);
  }
}

/**
 * GET /api/stream - Stream logs using Server-Sent Events
 * Query params:
 *   - channel: filter by specific channel (optional, default: all channels)
 */
// Each SSE client holds a connection, a keepalive timer, and two buffer
// listeners for as long as it stays open; the rate limiter only counts the
// initial request, so cap concurrent streams separately.
let openStreams = 0;

const STREAM_PING_MS = 15_000;

function maxSseConnections(): number {
  return parseInt(process.env.MAX_SSE_CONNECTIONS || '200', 10);
}

export function streamLogs(c: Context) {
  const buffer = getLogBuffer();
  const channel = c.req.query('channel');
  const maxStreams = maxSseConnections();

  // Hono drops the body of a HEAD answer, and its stream would never end.
  if (c.req.method === 'HEAD') return c.body(null);

  if (openStreams >= maxStreams) {
    return c.json({ error: 'Too many open streams' }, 503);
  }

  // One 'logs' and one 'clear' listener per stream; keep Node's leak warning
  // meaningful by sizing it to the cap rather than the default of 10.
  if (buffer.getMaxListeners() < maxStreams + 10) {
    buffer.setMaxListeners(maxStreams + 10);
  }

  openStreams++;

  return streamSSE(c, async (stream) => {
    try {
      // Keep connection alive
      const keepAlive = setInterval(async () => {
        // The person may have been blocked, or the key revoked, since it opened.
        if (await stillAllowed(c).catch(() => false)) {
          stream.writeSSE({ event: 'ping', data: 'ping' }).catch(() => {});
        } else {
          stream.abort();
        }
      }, STREAM_PING_MS);

      const onLogs = async (logs: LogEntry[]) => {
        // Filter by channel if requested
        const filtered = channel ? logs.filter((l) => l.channel === channel) : logs;

        if (filtered.length > 0) {
          try {
            await stream.writeSSE({
              event: 'logs',
              data: JSON.stringify(filtered),
            });
          } catch {
            // Ignore write errors
          }
        }
      };

      const onClear = async (clearedChannel?: string) => {
        if (!channel || clearedChannel === channel || !clearedChannel) {
          try {
            await stream.writeSSE({
              event: 'clear',
              data: JSON.stringify({ channel: clearedChannel || 'all' }),
            });
          } catch {}
        }
      };

      buffer.on('logs', onLogs);
      buffer.on('clear', onClear);

      // Wait until client disconnects
      const closed = new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(keepAlive);
          buffer.off('logs', onLogs);
          buffer.off('clear', onClear);
          resolve();
        });
      });

      await stream.writeSSE({ event: 'connected', data: 'ok' });
      await closed;
    } finally {
      openStreams--;
    }
  });
}
