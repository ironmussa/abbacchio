/**
 * SQLite Database Layer
 * Manages log, metric, and trace persistence using Bun's native SQLite
 */
import { Database } from 'bun:sqlite';
import { mkdirSync, existsSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

import { occurrencesSql, toOccurrences, type OccurrenceRow } from '../storage/occurrences.js';
import { SpanProfiler } from '../storage/span-profiles.js';
import { DEFAULT_SQL_ROWS, toSqlResult } from '../storage/sql-result.js';
import type {
  ChannelActivity,
  ErrorLog,
  LogCounts,
  LogPage,
  MetricPoint,
  MetricSample,
  QueryOpts,
  QueryResult,
  RunSelector,
  SampleSet,
  Occurrences,
  SpanProfile,
  SpanSample,
  SqlResult,
  SqlRow,
  TimeRange,
  VersionInfo,
} from '../storage/store.js';
import type { LogEntry, LogLevelLabel, MetricDataPoint, TraceSpan } from '../types.js';

export interface DatabaseConfig {
  path: string;
  walMode: boolean;
  /** Newest logs kept per channel. 0 = unlimited. */
  maxLogs: number;
  /** Newest metric data points kept per channel. 0 = unlimited. Defaults to `maxLogs`. */
  maxMetrics?: number;
  /** Newest spans kept per channel. 0 = unlimited. Defaults to `maxLogs`. */
  maxTraces?: number;
  ttlMs: number; // 0 = unlimited (time to live in milliseconds)
  ephemeral: boolean;
}

/** The tables retention prunes. */
type RetainedTable = 'logs' | 'metrics' | 'traces';

export interface TraceQueryOpts {
  limit?: number;
  offset?: number;
  channel?: string;
  traceId?: string;
  name?: string;
  since?: number;
  until?: number;
  order?: 'asc' | 'desc';
}

export interface TraceQueryResult {
  spans: TraceSpan[];
  count: number;
  total: number;
  limit: number;
  offset: number;
}

interface MetricPointRow {
  name: string;
  time_unix_nano: number;
  value: number;
  attributes: string | null;
}

interface RunFilter {
  sql: string;
  params: Array<string | number>;
}

interface SpanSampleRow {
  duration: number;
  status_code: number | null;
}

interface MetricSampleRow {
  type: string;
  unit: string | null;
  value: number;
  count: number | null;
  bucket_counts: string | null;
  explicit_bounds: string | null;
}

interface ActivityRow {
  channel: string;
  count: number;
  first: number;
}

interface ErrorRow {
  time: number;
  level: number;
  msg: string;
  channel: string;
  namespace: string | null;
  trace_id: string | null;
  version: string | number | null;
}

interface SpanDurationRow {
  channel: string;
  name: string;
  time: number;
  duration: number;
  failed: number;
}

interface VersionRow {
  channel: string;
  version: string | number;
  spans: number;
  metricPoints: number;
  logs: number;
  firstSeen: number | null;
  lastSeen: number | null;
}

/** Upper bound on rows pulled into memory for one side of a comparison. */
const MAX_COMPARE_SAMPLES = 200_000;

/** Upper bound on error logs read for one period. */
const MAX_ERROR_LOGS = 50_000;

const VERSION_EXPR = `json_extract(attributes, '$."service.version"')`;

/** A value SQLite can bind to a named parameter. */
type SqlBinding = string | number | null;

/** Named parameters of a statement, keyed with their `$` prefix. */
interface SqlParams {
  [name: string]: SqlBinding;
}

/** A row of the `logs` table. */
interface LogRow {
  id: string;
  level: number;
  /** Written only from LogEntry.levelLabel */
  level_label: LogLevelLabel;
  time: number;
  msg: string;
  namespace: string | null;
  channel: string;
  data: string;
  trace_id: string | null;
  span_id: string | null;
  source: string | null;
  instance_id: string | null;
  source_verified: number;
}

/** A row of the `traces` table. */
interface TraceRow {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  name: string;
  start_time_ms: number;
  end_time_ms: number;
  duration_ms: number | null;
  channel: string;
  attributes: string;
  status_code: number | null;
  status_message: string | null;
}

interface TotalRow {
  total: number;
}

interface CountRow {
  count: number;
}

/** A group of `logs` rows sharing channel, level and namespace. */
interface LogTallyRow extends CountRow {
  channel: string;
  level_label: string;
  ns: string;
}

/** How many logs of one channel have each level and each namespace. */
interface ChannelTally {
  levels: Map<string, number>;
  namespaces: Map<string, number>;
}

/** The namespace key of a log that has none. */
const NO_NAMESPACE = '(none)';

const TALLY_COLUMNS = `channel, level_label, COALESCE(namespace, '${NO_NAMESPACE}') as ns, COUNT(*) as count`;

function bump(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;

  if (next > 0) map.set(key, next);
  else map.delete(key);
}

function addInto(target: Record<string, number>, source: Map<string, number>): void {
  for (const [key, count] of source) {
    target[key] = (target[key] ?? 0) + count;
  }
}

function buildFtsQuery(input: string): string {
  const trimmed = input.trim();

  if (!trimmed) return '';
  const tokens = trimmed.split(/\s+/).filter(Boolean);

  return tokens
    .map((t) => {
      const sanitized = t.replace(/["'*(){}[\]^~\\:+\-!,;.]/g, '');

      if (!sanitized) return '';

      return '"' + sanitized + '"' + '*';
    })
    .filter(Boolean)
    .join(' AND ');
}

function addLevelAndNamespaceConditions(
  conditions: string[],
  params: SqlParams,
  levels?: string[],
  namespaces?: string[],
) {
  if (levels && levels.length > 0) {
    const placeholders = levels.map((_, i) => `$lvl${i}`);
    conditions.push(`level_label IN (${placeholders.join(', ')})`);
    levels.forEach((lbl, i) => {
      params[`$lvl${i}`] = lbl;
    });
  }

  if (namespaces && namespaces.length > 0) {
    const hasNone = namespaces.includes('(none)');
    const named = namespaces.filter((n) => n !== '(none)');
    const parts: string[] = [];

    if (hasNone) parts.push('namespace IS NULL');

    if (named.length > 0) {
      const placeholders = named.map((_, i) => `$ns${i}`);
      parts.push(`namespace IN (${placeholders.join(', ')})`);
      named.forEach((ns, i) => {
        params[`$ns${i}`] = ns;
      });
    }

    conditions.push(`(${parts.join(' OR ')})`);
  }
}

/**
 * Clamp the limit/offset of a paged query and map its order to SQL.
 */
function normalizePaging(opts: Pick<QueryOpts, 'limit' | 'offset' | 'order'>) {
  const limit = Math.min(Math.max(opts.limit || 100, 1), 10_000);
  const offset = Math.max(opts.offset || 0, 0);
  const order = opts.order === 'asc' ? 'ASC' : 'DESC';

  return { limit, offset, order };
}

/**
 * Where the database lives unless SQLITE_PATH says otherwise. Absolute and
 * shared with the MCP server, which reads the same file.
 */
export const DEFAULT_DB_PATH = join(homedir(), '.abbacchio', 'logs.db');

/** SQLITE_PATH, or the shared default. A leading `~/` means the home directory (.env files don't expand it). */
export function resolveDbPath(configured = process.env.SQLITE_PATH): string {
  if (!configured) return DEFAULT_DB_PATH;

  return configured.startsWith('~/') ? join(homedir(), configured.slice(2)) : configured;
}

/** A row count from the environment, or undefined when it is unset or not a number. */
function envCount(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const count = parseInt(raw, 10);

  return Number.isFinite(count) && count >= 0 ? count : undefined;
}

function getDefaultConfig(): DatabaseConfig {
  return {
    path: resolveDbPath(),
    walMode: process.env.SQLITE_WAL !== 'false',
    maxLogs: parseInt(process.env.SQLITE_MAX_LOGS || '100000', 10),
    maxMetrics: envCount(process.env.SQLITE_MAX_METRICS),
    maxTraces: envCount(process.env.SQLITE_MAX_TRACES),
    ttlMs: parseInt(process.env.SQLITE_TTL_MS || '0', 10),
    ephemeral: process.env.SQLITE_EPHEMERAL === 'true',
  };
}

export class LogDatabase {
  private db: Database;
  private readonlyDb: Database;
  private config: DatabaseConfig;

  // Prepared statements
  private insertLogStmt!: ReturnType<Database['prepare']>;
  private maxLogRowidStmt!: ReturnType<Database['prepare']>;
  private indexLogsStmt!: ReturnType<Database['prepare']>;
  private insertMetricStmt!: ReturnType<Database['prepare']>;
  private insertSpanStmt!: ReturnType<Database['prepare']>;

  // Level and namespace counts of the `logs` table per channel. Counting them
  // with GROUP BY scans the whole table on the event loop, so they are loaded
  // once and then moved with every insert and delete.
  private logTallies = new Map<string, ChannelTally>();

  // Pruning state
  private pruneTimer: ReturnType<typeof setInterval>;

  // Buffering state
  private logQueue: LogEntry[] = [];
  private metricQueue: MetricDataPoint[] = [];
  private spanQueue: TraceSpan[] = [];
  private flushTimer: ReturnType<typeof setInterval>;
  private flushInterval = parseInt(process.env.FLUSH_INTERVAL || '100', 10);
  private maxBufferSize = 1000;

  constructor(config: Partial<DatabaseConfig> = {}) {
    this.config = { ...getDefaultConfig(), ...config };

    // A database in memory has no directory. Bun on Windows throws for an
    // existing directory such as '.', '..' or 'C:/' even with recursive: true,
    // so only a missing one is created.
    const dir = dirname(this.config.path);

    if (this.config.path !== ':memory:' && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    // Ephemeral mode: Delete DB if it exists
    if (this.config.ephemeral && existsSync(this.config.path)) {
      try {
        unlinkSync(this.config.path);
        console.log(`[Database] Ephemeral mode: Deleted existing DB at ${this.config.path}`);
      } catch (err) {
        console.warn(`[Database] Failed to delete ephemeral DB: ${err}`);
      }
    }

    this.db = new Database(this.config.path);

    if (this.config.path === ':memory:') {
      this.readonlyDb = this.db;
    } else {
      this.readonlyDb = new Database(this.config.path, { readonly: true });
    }

    // Performance pragmas for high-throughput
    if (this.config.walMode) {
      this.db.run('PRAGMA journal_mode = WAL');
      this.db.run('PRAGMA synchronous = OFF');
    } else {
      this.db.run('PRAGMA journal_mode = MEMORY');
      this.db.run('PRAGMA synchronous = OFF');
    }

    // RAM footprint pragmas (env-tunable; lower these to use less memory).
    // cache_size is in KiB when negative; mmap_size in bytes. Set either to 0 to disable.
    const cacheSize = parseInt(process.env.SQLITE_CACHE_SIZE || '-64000', 10); // 64MB cache
    const mmapSize = parseInt(process.env.SQLITE_MMAP_SIZE || '268435456', 10); // 256MB memory-mapped I/O
    this.db.run(`PRAGMA cache_size = ${cacheSize}`);
    this.db.run('PRAGMA temp_store = MEMORY');
    this.db.run(`PRAGMA mmap_size = ${mmapSize}`);
    this.db.run('PRAGMA page_size = 8192'); // Larger pages

    // Incremental auto-vacuum so retention pruning returns freed disk to the OS.
    // auto_vacuum only takes effect on an empty DB or after a full VACUUM, so we
    // set it before createTables() and convert any pre-existing DB exactly once.
    if (this.config.path !== ':memory:') {
      const current = this.db
        .prepare<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum')
        .get()?.auto_vacuum;

      this.db.run('PRAGMA auto_vacuum = INCREMENTAL');

      if (current !== 2) {
        // 2 = INCREMENTAL. Rebuild existing DB to apply it (cheap on a fresh/empty file).
        this.db.run('VACUUM');
      }
    }

    this.createTables();
    this.prepareStatements();
    this.loadLogTallies();

    // Background pruning
    this.pruneTimer = setInterval(() => this.pruneIfNeeded(), 30_000);

    // Background flush
    this.flushTimer = setInterval(() => this.flush(), this.flushInterval);
  }

  /**
   * Add a column to a table if it doesn't already exist (idempotent migration).
   */
  private addColumnIfMissing(table: string, column: string, definition: string): void {
    const cols = this.db.prepare<{ name: string }, []>(`PRAGMA table_info(${table})`).all();

    if (cols.some((c) => c.name === column)) return;
    this.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  /**
   * Map a raw logs row to a LogEntry.
   */
  private rowToLog(row: LogRow): LogEntry {
    return {
      id: row.id,
      level: row.level,
      levelLabel: row.level_label,
      time: row.time,
      msg: row.msg,
      namespace: row.namespace || undefined,
      channel: row.channel,
      data: JSON.parse(row.data),
      traceId: row.trace_id || undefined,
      spanId: row.span_id || undefined,
      source: row.source || undefined,
      instanceId: row.instance_id || undefined,
      sourceVerified: row.source_verified === 1,
    };
  }

  private createTables(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS logs (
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

    // Migration: add emitter-identity columns to pre-existing tables.
    this.addColumnIfMissing('logs', 'source', 'TEXT');
    this.addColumnIfMissing('logs', 'instance_id', 'TEXT');
    this.addColumnIfMissing('logs', 'source_verified', 'INTEGER NOT NULL DEFAULT 0');

    this.db.run('CREATE INDEX IF NOT EXISTS idx_logs_channel_time ON logs(channel, time DESC)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_logs_level ON logs(level)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_logs_time ON logs(time DESC)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_logs_trace_id ON logs(trace_id)');
    // (channel, rowid): the per-channel count cap finds a channel's Nth newest row with it.
    this.db.run('CREATE INDEX IF NOT EXISTS idx_logs_channel ON logs(channel)');

    // FTS5 full-text search index on msg and data columns
    const ftsExists = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='logs_fts'")
      .get();

    this.db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS logs_fts USING fts5(
        msg, data,
        content=logs,
        content_rowid=rowid,
        tokenize='unicode61 remove_diacritics 2'
      )
    `);

    this.configureFtsTriggers();

    if (!ftsExists) {
      this.db.run("INSERT INTO logs_fts(logs_fts) VALUES('rebuild')");
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS metrics (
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

    // Migration: histogram shape (previously dropped on persist, so only the
    // sum survived and means/percentiles could not be computed).
    this.addColumnIfMissing('metrics', 'count', 'INTEGER');
    this.addColumnIfMissing('metrics', 'bucket_counts', 'TEXT');
    this.addColumnIfMissing('metrics', 'explicit_bounds', 'TEXT');

    this.db.run(
      'CREATE INDEX IF NOT EXISTS idx_metrics_channel_time ON metrics(channel, time_unix_nano DESC)',
    );
    this.db.run('CREATE INDEX IF NOT EXISTS idx_metrics_name ON metrics(name)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_metrics_channel ON metrics(channel)');

    this.db.run(`
      CREATE TABLE IF NOT EXISTS traces (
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

    // Migration: exact fractional duration (start/end_time_ms are truncated to whole ms).
    this.addColumnIfMissing('traces', 'duration_ms', 'REAL');

    this.db.run(
      'CREATE INDEX IF NOT EXISTS idx_traces_channel ON traces(channel, start_time_ms DESC)',
    );
    this.db.run('CREATE INDEX IF NOT EXISTS idx_traces_trace_id ON traces(trace_id)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_traces_channel_rowid ON traces(channel)');
  }

  /**
   * Rows reach the index in bulk at the end of each flush (see `flush`), not
   * through an insert trigger: a trigger runs one statement per row and was
   * most of the cost of an insert. Only deletes keep a trigger.
   *
   * An older version of this server left an insert trigger in the file, and
   * the Rust server in `deferred` mode leaves a watermark table and a guarded
   * delete trigger. Both are brought back to the plain layout here.
   */
  private configureFtsTriggers(): void {
    const deferred = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='logs_fts_state'")
      .get();

    this.db.transaction(() => {
      this.db.run('DROP TRIGGER IF EXISTS logs_fts_insert');
      this.db.run('DROP TRIGGER IF EXISTS logs_fts_delete');

      if (deferred) {
        // Rows above the watermark never reached the index: catch up.
        this.db.run(`
          INSERT INTO logs_fts(rowid, msg, data)
            SELECT rowid, msg, data FROM logs
            WHERE rowid > (SELECT indexed_rowid FROM logs_fts_state)
        `);
        this.db.run('DROP TABLE logs_fts_state');
      }

      this.db.run(`
        CREATE TRIGGER logs_fts_delete AFTER DELETE ON logs BEGIN
          INSERT INTO logs_fts(logs_fts, rowid, msg, data) VALUES('delete', old.rowid, old.msg, old.data);
        END
      `);
    })();
  }

  private prepareStatements(): void {
    this.maxLogRowidStmt = this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS rowid FROM logs');

    this.indexLogsStmt = this.db.prepare(
      'INSERT INTO logs_fts(rowid, msg, data) SELECT rowid, msg, data FROM logs WHERE rowid > $after',
    );

    this.insertLogStmt = this.db.prepare(`
      INSERT OR IGNORE INTO logs (id, level, level_label, time, msg, namespace, channel, data, trace_id, span_id, source, instance_id, source_verified)
      VALUES ($id, $level, $levelLabel, $time, $msg, $namespace, $channel, $data, $traceId, $spanId, $source, $instanceId, $sourceVerified)
    `);

    this.insertMetricStmt = this.db.prepare(`
      INSERT INTO metrics (name, description, unit, type, channel, time_unix_nano, value, attributes, count, bucket_counts, explicit_bounds)
      VALUES ($name, $description, $unit, $type, $channel, $timeUnixNano, $value, $attributes, $count, $bucketCounts, $explicitBounds)
    `);

    this.insertSpanStmt = this.db.prepare(`
      INSERT OR REPLACE INTO traces (trace_id, span_id, parent_span_id, name, start_time_ms, end_time_ms, duration_ms, channel, attributes, status_code, status_message)
      VALUES ($traceId, $spanId, $parentSpanId, $name, $startTimeMs, $endTimeMs, $durationMs, $channel, $attributes, $statusCode, $statusMessage)
    `);
  }

  // ──────── LOG TALLIES ────────

  private tally(row: LogTallyRow, sign: 1 | -1): void {
    let channel = this.logTallies.get(row.channel);

    if (!channel) {
      channel = { levels: new Map(), namespaces: new Map() };
      this.logTallies.set(row.channel, channel);
    }

    bump(channel.levels, row.level_label, sign * row.count);
    bump(channel.namespaces, row.ns, sign * row.count);

    if (channel.levels.size === 0) this.logTallies.delete(row.channel);
  }

  private loadLogTallies(): void {
    this.logTallies.clear();

    const rows = this.db
      .prepare<LogTallyRow, []>(`SELECT ${TALLY_COLUMNS} FROM logs GROUP BY 1, 2, 3`)
      .all();

    for (const row of rows) this.tally(row, 1);
  }

  /**
   * Delete the logs matching `where` and take them out of the tallies. The rows
   * are counted first, which reads only the ones about to go.
   */
  private deleteLogsWhere(where: string, ...params: (string | number)[]): void {
    const doomed = this.db
      .prepare<LogTallyRow, (string | number)[]>(
        `SELECT ${TALLY_COLUMNS} FROM logs WHERE ${where} GROUP BY 1, 2, 3`,
      )
      .all(...params);

    if (doomed.length === 0) return;

    this.db.prepare(`DELETE FROM logs WHERE ${where}`).run(...params);

    for (const row of doomed) this.tally(row, -1);
  }

  // ──────── LOGS ────────

  insert(entry: LogEntry): void {
    this.logQueue.push(entry);

    if (this.logQueue.length >= this.maxBufferSize) this.flush();
  }

  insertBatch(entries: LogEntry[]): void {
    this.logQueue.push(...entries);

    if (this.logQueue.length >= this.maxBufferSize) this.flush();
  }

  queueMetricBatch(metrics: MetricDataPoint[]): void {
    this.metricQueue.push(...metrics);

    if (this.metricQueue.length >= this.maxBufferSize) this.flush();
  }

  queueSpanBatch(spans: TraceSpan[]): void {
    this.spanQueue.push(...spans);

    if (this.spanQueue.length >= this.maxBufferSize) this.flush();
  }

  // ──────── FLUSH ────────

  private highestLogRowid(): number {
    const row = this.maxLogRowidStmt.get() as { rowid: number };

    return row.rowid;
  }

  public flush(): void {
    if (this.logQueue.length === 0 && this.metricQueue.length === 0 && this.spanQueue.length === 0)
      return;

    const logs = this.logQueue;
    const metrics = this.metricQueue;
    const spans = this.spanQueue;

    this.logQueue = [];
    this.metricQueue = [];
    this.spanQueue = [];

    // INSERT OR IGNORE skips a duplicate id, so only the rows written are tallied.
    const written: LogEntry[] = [];

    const runTransaction = this.db.transaction(() => {
      // New rows take rowids above the highest one, also after a clear() that
      // lets old rowids be reused, so this marks where this flush starts.
      const rowidBefore = logs.length > 0 ? this.highestLogRowid() : 0;

      for (const entry of logs) {
        const { changes } = this.insertLogStmt.run({
          $id: entry.id,
          $level: entry.level,
          $levelLabel: entry.levelLabel,
          $time: entry.time,
          $msg: entry.msg,
          $namespace: entry.namespace || null,
          $channel: entry.channel,
          $data: JSON.stringify(entry.data),
          $traceId: entry.traceId || null,
          $spanId: entry.spanId || null,
          $source: entry.source || null,
          $instanceId: entry.instanceId || null,
          $sourceVerified: entry.sourceVerified ? 1 : 0,
        });

        if (changes > 0) written.push(entry);
      }

      // One statement indexes every row of this flush for full-text search.
      if (written.length > 0) this.indexLogsStmt.run({ $after: rowidBefore });

      for (const m of metrics) {
        this.insertMetricStmt.run({
          $name: m.name,
          $description: m.description || null,
          $unit: m.unit || null,
          $type: m.type,
          $channel: m.channel,
          $timeUnixNano: m.timeUnixNano,
          $value: m.value,
          $attributes: JSON.stringify(m.attributes),
          $count: m.count ?? null,
          $bucketCounts: m.bucketCounts ? JSON.stringify(m.bucketCounts) : null,
          $explicitBounds: m.explicitBounds ? JSON.stringify(m.explicitBounds) : null,
        });
      }

      for (const s of spans) {
        this.insertSpanStmt.run({
          $traceId: s.traceId,
          $spanId: s.spanId,
          $parentSpanId: s.parentSpanId || null,
          $name: s.name,
          $startTimeMs: s.startTimeMs,
          $endTimeMs: s.endTimeMs,
          $durationMs: s.durationMs ?? null,
          $channel: s.channel,
          $attributes: JSON.stringify(s.attributes),
          $statusCode: s.status?.code ?? null,
          $statusMessage: s.status?.message ?? null,
        });
      }
    });

    runTransaction();

    for (const entry of written) {
      this.tally(
        {
          channel: entry.channel,
          level_label: entry.levelLabel,
          ns: entry.namespace || NO_NAMESPACE,
          count: 1,
        },
        1,
      );
    }
  }

  // ──────── QUERIES ────────

  query(opts: QueryOpts = {}): QueryResult {
    const { limit, offset, order } = normalizePaging(opts);

    const conditions: string[] = [];
    const params: SqlParams = {};
    let useFts = false;

    if (opts.channel) {
      conditions.push('logs.channel = $channel');
      params.$channel = opts.channel;
    }

    if (opts.level !== undefined) {
      conditions.push('logs.level >= $level');
      params.$level = opts.level;
    }

    addLevelAndNamespaceConditions(conditions, params, opts.levels, opts.namespaces);

    if (opts.search) {
      const ftsQuery = buildFtsQuery(opts.search);

      if (ftsQuery) {
        useFts = true;
        conditions.push('logs_fts MATCH $ftsSearch');
        params.$ftsSearch = ftsQuery;
      }
    }

    if (opts.since !== undefined) {
      conditions.push('logs.time >= $since');
      params.$since = opts.since;
    }

    if (opts.until !== undefined) {
      conditions.push('logs.time <= $until');
      params.$until = opts.until;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const from = useFts ? 'logs JOIN logs_fts ON logs.rowid = logs_fts.rowid' : 'logs';

    const countRow = this.db
      .prepare<TotalRow, SqlParams>(`SELECT COUNT(*) as total FROM ${from} ${where}`)
      .get(params);

    // COUNT(*) without GROUP BY always returns exactly one row.
    const total = countRow?.total ?? 0;

    const rows = this.db
      .prepare<LogRow, SqlParams>(
        `SELECT logs.* FROM ${from} ${where} ORDER BY logs.time ${order}, logs.rowid ${order} LIMIT $limit OFFSET $offset`,
      )
      .all({ ...params, $limit: limit, $offset: offset });

    const logs: LogEntry[] = rows.map((row) => this.rowToLog(row));

    return { logs, count: logs.length, total, limit, offset };
  }

  queryTraces(opts: TraceQueryOpts = {}): TraceQueryResult {
    const { limit, offset, order } = normalizePaging(opts);

    const conditions: string[] = [];
    const params: SqlParams = {};

    if (opts.channel) {
      conditions.push('channel = $channel');
      params.$channel = opts.channel;
    }

    if (opts.traceId) {
      conditions.push('trace_id = $traceId');
      params.$traceId = opts.traceId;
    }

    if (opts.name) {
      conditions.push('name LIKE $name');
      params.$name = `%${opts.name}%`;
    }

    if (opts.since !== undefined) {
      conditions.push('start_time_ms >= $since');
      params.$since = opts.since;
    }

    if (opts.until !== undefined) {
      conditions.push('start_time_ms <= $until');
      params.$until = opts.until;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRow = this.db
      .prepare<TotalRow, SqlParams>(`SELECT COUNT(*) as total FROM traces ${where}`)
      .get(params);

    // COUNT(*) without GROUP BY always returns exactly one row.
    const total = countRow?.total ?? 0;

    const rows = this.db
      .prepare<TraceRow, SqlParams>(
        `SELECT * FROM traces ${where} ORDER BY start_time_ms ${order} LIMIT $limit OFFSET $offset`,
      )
      .all({ ...params, $limit: limit, $offset: offset });

    const spans: TraceSpan[] = rows.map((row) => ({
      traceId: row.trace_id,
      spanId: row.span_id,
      parentSpanId: row.parent_span_id || undefined,
      name: row.name,
      startTimeMs: row.start_time_ms,
      endTimeMs: row.end_time_ms,
      durationMs: row.duration_ms ?? row.end_time_ms - row.start_time_ms,
      channel: row.channel,
      attributes: JSON.parse(row.attributes),
      status:
        row.status_code !== null
          ? {
              code: row.status_code,
              message: row.status_message || undefined,
            }
          : undefined,
    }));

    return { spans, count: spans.length, total, limit, offset };
  }

  // ──────── RUN COMPARISON ────────

  private runConditions(
    name: string | undefined,
    sel: RunSelector,
    timeColumn: string,
    timeScale: number,
  ): RunFilter {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (name !== undefined) {
      conditions.push('name = ?');
      params.push(name);
    }

    if (sel.channel) {
      conditions.push('channel = ?');
      params.push(sel.channel);
    }

    if (sel.version) {
      conditions.push(`${VERSION_EXPR} = ?`);
      params.push(sel.version);
    }

    if (sel.since !== undefined) {
      conditions.push(`${timeColumn} >= ?`);
      params.push(sel.since * timeScale);
    }

    if (sel.until !== undefined) {
      conditions.push(`${timeColumn} <= ?`);
      params.push(sel.until * timeScale);
    }

    if (sel.windows !== undefined) {
      if (sel.windows.length === 0) {
        conditions.push('0 = 1');
      } else {
        conditions.push(`(${sel.windows.map(() => `${timeColumn} BETWEEN ? AND ?`).join(' OR ')})`);

        for (const w of sel.windows) params.push(w.since * timeScale, w.until * timeScale);
      }
    }

    return { sql: conditions.length > 0 ? conditions.join(' AND ') : '1 = 1', params };
  }

  /** Durations of every span called `name` in the selected run. */
  selectSpanSamples(
    name: string,
    sel: RunSelector,
    limit = MAX_COMPARE_SAMPLES,
  ): SampleSet<SpanSample> {
    this.flush();
    const { sql, params } = this.runConditions(name, sel, 'start_time_ms', 1);

    // SAFETY: the row shape matches the SELECT column list.
    const rows = this.db
      .prepare(
        `SELECT COALESCE(duration_ms, end_time_ms - start_time_ms) AS duration, status_code FROM traces WHERE ${sql} ORDER BY start_time_ms DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as SpanSampleRow[];

    const truncated = rows.length > limit;

    return {
      samples: rows
        .slice(0, limit)
        .map((r) => ({ durationMs: r.duration, error: r.status_code === 2 })),
      truncated,
    };
  }

  /** Data points of the metric called `name` in the selected run. */
  selectMetricSamples(
    name: string,
    sel: RunSelector,
    limit = MAX_COMPARE_SAMPLES,
  ): SampleSet<MetricSample> {
    this.flush();
    const { sql, params } = this.runConditions(name, sel, 'time_unix_nano', 1_000_000);

    // SAFETY: the row shape matches the SELECT column list.
    const rows = this.db
      .prepare(
        `SELECT type, unit, value, count, bucket_counts, explicit_bounds FROM metrics WHERE ${sql} ORDER BY time_unix_nano DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as MetricSampleRow[];

    const truncated = rows.length > limit;

    return {
      samples: rows.slice(0, limit).map((r) => ({
        type: r.type,
        unit: r.unit ?? null,
        value: r.value,
        count: r.count ?? null,
        bucketCounts: r.bucket_counts ? JSON.parse(r.bucket_counts) : null,
        explicitBounds: r.explicit_bounds ? JSON.parse(r.explicit_bounds) : null,
      })),
      truncated,
    };
  }

  /**
   * Every data point of a channel whose metric name starts with `prefix`, from
   * `sinceMs` on, oldest first. For readers that study a window of one source
   * (the browser monitor's rules), not for paging through a channel.
   */
  selectMetricPointsSince(
    channel: string,
    prefix: string,
    sinceMs: number,
    limit = MAX_COMPARE_SAMPLES,
  ): SampleSet<MetricPoint> {
    this.flush();

    // SAFETY: the row shape matches the SELECT column list.
    const rows = this.db
      .prepare(
        `SELECT name, time_unix_nano, value, attributes FROM metrics
       WHERE channel = ? AND time_unix_nano >= ? AND substr(name, 1, ?) = ?
       ORDER BY time_unix_nano DESC LIMIT ?`,
      )
      .all(channel, sinceMs * 1_000_000, prefix.length, prefix, limit + 1) as MetricPointRow[];

    const truncated = rows.length > limit;

    return {
      samples: rows
        .slice(0, limit)
        .reverse()
        .map((r) => ({
          name: r.name,
          timeMs: r.time_unix_nano / 1_000_000,
          value: r.value,
          attributes: r.attributes ? JSON.parse(r.attributes) : {},
        })),
      truncated,
    };
  }

  /** Distinct span names in the selected run, most frequent first. */
  listSpanNames(sel: RunSelector): string[] {
    this.flush();
    const { sql, params } = this.runConditions(undefined, sel, 'start_time_ms', 1);

    // SAFETY: the row shape matches the SELECT column list.
    const rows = this.db
      .prepare(
        `SELECT name, COUNT(*) AS n FROM traces WHERE ${sql} GROUP BY name ORDER BY n DESC, name`,
      )
      .all(...params) as Array<{ name: string; n: number }>;

    return rows.map((r) => r.name);
  }

  /** Distinct `service.version` values seen per channel, across spans, metrics and logs. */
  listVersions(channel?: string): VersionInfo[] {
    this.flush();
    const channelFilter = channel ? 'AND channel = ?' : '';
    const params = channel ? [channel, channel, channel] : [];
    const logVersion = `json_extract(data, '$."service.version"')`;

    // SAFETY: the row shape matches the outer SELECT column list.
    const rows = this.db
      .prepare(`
      SELECT channel, version, SUM(spans) AS spans, SUM(points) AS metricPoints, SUM(logs) AS logs,
             MIN(first_seen) AS firstSeen, MAX(last_seen) AS lastSeen
      FROM (
        SELECT channel, ${VERSION_EXPR} AS version, COUNT(*) AS spans, 0 AS points, 0 AS logs,
               MIN(start_time_ms) AS first_seen, MAX(start_time_ms) AS last_seen
        FROM traces WHERE ${VERSION_EXPR} IS NOT NULL ${channelFilter} GROUP BY channel, version
        UNION ALL
        SELECT channel, ${VERSION_EXPR}, 0, COUNT(*), 0,
               MIN(time_unix_nano) / 1000000, MAX(time_unix_nano) / 1000000
        FROM metrics WHERE ${VERSION_EXPR} IS NOT NULL ${channelFilter} GROUP BY channel, 2
        UNION ALL
        SELECT channel, ${logVersion}, 0, 0, COUNT(*), MIN(time), MAX(time)
        FROM logs WHERE ${logVersion} IS NOT NULL ${channelFilter} GROUP BY channel, 2
      )
      GROUP BY channel, version
      ORDER BY lastSeen DESC
    `)
      .all(...params) as VersionRow[];

    return rows.map((r) => ({
      channel: r.channel,
      version: String(r.version),
      spans: r.spans,
      metricPoints: r.metricPoints,
      logs: r.logs,
      firstSeen: r.firstSeen === null ? null : Math.floor(r.firstSeen),
      lastSeen: r.lastSeen === null ? null : Math.floor(r.lastSeen),
    }));
  }

  // ──────── CHANGES ────────

  private rangeConditions({ channel, since, until }: TimeRange, timeColumn: string): RunFilter {
    const sql = `${timeColumn} BETWEEN ? AND ?`;

    return channel
      ? { sql: `channel = ? AND ${sql}`, params: [channel, since, until] }
      : { sql, params: [since, until] };
  }

  selectActivity(range: TimeRange): ChannelActivity[] {
    const channels = new Map<string, ChannelActivity>();

    const tables = [
      { table: 'logs', timeColumn: 'time', field: 'logs' },
      { table: 'traces', timeColumn: 'start_time_ms', field: 'spans' },
    ] as const;

    for (const { table, timeColumn, field } of tables) {
      const { sql, params } = this.rangeConditions(range, timeColumn);

      const rows = this.db
        .prepare<ActivityRow, (string | number)[]>(
          `SELECT channel, COUNT(*) AS count, MIN(${timeColumn}) AS first
           FROM ${table} WHERE ${sql} GROUP BY channel`,
        )
        .all(...params);

      for (const { channel, count, first } of rows) {
        const entry = channels.get(channel) ?? { channel, logs: 0, spans: 0, firstSeen: first };

        entry[field] = count;
        entry.firstSeen = Math.min(entry.firstSeen, first);
        channels.set(channel, entry);
      }
    }

    return [...channels.values()].sort((a, b) => (a.channel < b.channel ? -1 : 1));
  }

  selectErrorLogs(range: TimeRange, limit = MAX_ERROR_LOGS): SampleSet<ErrorLog> {
    const { sql, params } = this.rangeConditions(range, 'time');

    // Errors are few and a period is not, so the level index is the one to read.
    const rows = this.db
      .prepare<ErrorRow, (string | number)[]>(
        `SELECT time, level, msg, channel, namespace, trace_id,
                json_extract(data, '$."service.version"') AS version
         FROM logs INDEXED BY idx_logs_level WHERE level >= 50 AND ${sql}
         ORDER BY time DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit + 1);

    return {
      samples: rows.slice(0, limit).map((r) => ({
        time: r.time,
        level: r.level,
        msg: r.msg,
        channel: r.channel,
        namespace: r.namespace ?? undefined,
        traceId: r.trace_id ?? undefined,
        version: r.version === null ? undefined : String(r.version),
      })),
      truncated: rows.length > limit,
    };
  }

  /** Percentiles are computed outside SQL: SQLite needs a window function, several times slower. */
  selectSpanProfiles(range: TimeRange, periodMs: number): SpanProfile[] {
    const { sql, params } = this.rangeConditions(range, 'start_time_ms');
    const profiler = new SpanProfiler(periodMs);

    const rows = this.db
      .prepare<SpanDurationRow, (string | number)[]>(
        `SELECT channel, name, start_time_ms AS time,
                COALESCE(duration_ms, end_time_ms - start_time_ms) AS duration,
                COALESCE(status_code = 2, 0) AS failed
         FROM traces WHERE ${sql}`,
      )
      .iterate(...params);

    for (const row of rows) profiler.add(row);

    return profiler.profiles();
  }

  selectGaugeProfiles({ channel, since, until }: TimeRange, periodMs: number): SpanProfile[] {
    const profiler = new SpanProfiler(periodMs);

    const rows = this.db
      .prepare<SpanDurationRow, (string | number)[]>(
        `SELECT channel, name, time_unix_nano / 1000000 AS time, value AS duration, 0 AS failed
         FROM metrics
         WHERE type = 'Gauge' AND unit = 'ms' AND time_unix_nano BETWEEN ? AND ?
           ${channel ? 'AND channel = ?' : ''}`,
      )
      .iterate(since * 1_000_000, until * 1_000_000, ...(channel ? [channel] : []));

    for (const row of rows) profiler.add(row);

    return profiler.profiles();
  }

  selectOccurrences(
    { channel, since, until }: TimeRange & { channel: string },
    bucketMs: number,
    buckets: number[],
  ): Occurrences {
    const rows = this.db
      .prepare<OccurrenceRow, (string | number)[]>(
        occurrencesSql({ traces: 'traces', metrics: 'metrics' }, '/', bucketMs, buckets),
      )
      .all(channel, since, until, channel, since * 1_000_000, until * 1_000_000);

    return toOccurrences(rows);
  }

  // ──────── SQL EXECUTION ────────

  executeSql(sql: string): SqlResult {
    const stripped = sql
      .replace(/--[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .trim();

    const firstWord = stripped.split(/\s+/)[0]?.toUpperCase();

    if (firstWord !== 'SELECT' && firstWord !== 'WITH') {
      throw new Error('Only SELECT queries are allowed');
    }

    // Reject multi-statement payloads (single trailing semicolon is OK).
    const withoutTrailing = stripped.replace(/;\s*$/, '');

    if (withoutTrailing.includes(';')) {
      throw new Error('Only a single statement is allowed');
    }

    // Deny-list of dangerous constructs reachable through SELECT/WITH
    // (ATTACH, PRAGMA, load_extension, and pragma_* table-valued functions
    // can read sqlite_master paths or attach arbitrary DB files on disk).
    if (
      /\b(ATTACH|DETACH|PRAGMA|LOAD_EXTENSION|SQLITE_MASTER|pragma_[a-z_]+)\b/i.test(
        withoutTrailing,
      )
    ) {
      throw new Error('Query contains disallowed keyword');
    }

    const finalSql = /\bLIMIT\b/i.test(withoutTrailing)
      ? withoutTrailing
      : `${withoutTrailing} LIMIT ${DEFAULT_SQL_ROWS}`;

    // With :memory: the "readonly" handle is the writable connection, and the
    // keyword checks above can't see past a CTE (WITH x AS (...) DELETE ...).
    // query_only makes SQLite itself refuse writes; bun:sqlite is synchronous,
    // so nothing else runs on this connection while the flag is on.
    const sharesWriter = this.readonlyDb === this.db;
    const start = performance.now();
    let rows: SqlRow[];

    if (sharesWriter) this.db.run('PRAGMA query_only = ON');

    try {
      rows = this.readonlyDb.prepare<SqlRow, []>(finalSql).all();
    } finally {
      if (sharesWriter) this.db.run('PRAGMA query_only = OFF');
    }

    return toSqlResult(rows.length > 0 ? Object.keys(rows[0]) : [], rows, start);
  }

  getCounts(channel?: string): LogCounts {
    const levels: Record<string, number> = {};
    const namespaces: Record<string, number> = {};
    const tallies = channel ? [this.logTallies.get(channel)] : [...this.logTallies.values()];

    for (const tally of tallies) {
      if (!tally) continue;
      addInto(levels, tally.levels);
      addInto(namespaces, tally.namespaces);
    }

    const total = Object.values(levels).reduce((sum, count) => sum + count, 0);

    return { levels, namespaces, total };
  }

  // ──────── LOOKUPS ────────

  /**
   * Get logs after a given ID using cursor-based pagination.
   * Uses the rowid to efficiently find logs inserted after the given ID.
   * If the cursor row is gone (pruned by retention), every surviving row is
   * newer than it, so the scan starts from the oldest remaining log instead of
   * comparing against NULL (which would match nothing and stall pollers forever).
   */
  queryAfterId(
    afterId: string,
    channel?: string,
    limit = 500,
    levels?: string[],
    namespaces?: string[],
  ): LogEntry[] {
    const rows = this.selectCursorRows(
      'rowid > COALESCE((SELECT rowid FROM logs WHERE id = $afterId), 0)',
      { $afterId: afterId, $limit: limit },
      'time ASC, rowid ASC',
      channel,
      levels,
      namespaces,
    );

    return rows.map((row) => this.rowToLog(row));
  }

  /**
   * Get logs before a given ID using cursor-based pagination (backward/older).
   * Returns logs in chronological (ASC) order for direct prepending.
   */
  queryBeforeId(
    beforeId: string,
    channel?: string,
    limit = 500,
    levels?: string[],
    namespaces?: string[],
  ): LogPage {
    const rows = this.selectCursorRows(
      'rowid < (SELECT rowid FROM logs WHERE id = $beforeId)',
      { $beforeId: beforeId, $limit: limit + 1 },
      'rowid DESC',
      channel,
      levels,
      namespaces,
    );

    const hasMore = rows.length > limit;
    const resultRows = hasMore ? rows.slice(0, limit) : rows;

    // Reverse to chronological order (oldest first)
    resultRows.reverse();

    const logs: LogEntry[] = resultRows.map((row) => this.rowToLog(row));

    return { logs, hasMore };
  }

  /**
   * Select log rows matching a cursor condition plus the channel, level and
   * namespace filters. `params` must bind the cursor and `$limit`.
   */
  private selectCursorRows(
    cursor: string,
    params: SqlParams,
    orderBy: string,
    channel?: string,
    levels?: string[],
    namespaces?: string[],
  ): LogRow[] {
    const conditions = [cursor];

    if (channel) {
      conditions.push('channel = $channel');
      params.$channel = channel;
    }

    addLevelAndNamespaceConditions(conditions, params, levels, namespaces);

    const where = `WHERE ${conditions.join(' AND ')}`;

    return this.db
      .prepare<LogRow, SqlParams>(`SELECT * FROM logs ${where} ORDER BY ${orderBy} LIMIT $limit`)
      .all(params);
  }

  queryById(id: string): { time: number; channel: string } | null {
    const row = this.db
      .prepare<{ time: number; channel: string }, string>(
        'SELECT time, channel FROM logs WHERE id = ?',
      )
      .get(id);

    return row || null;
  }

  // ──────── COMMON ────────

  getChannels(): string[] {
    return [...this.logTallies.keys()].sort();
  }

  clear(channel?: string): void {
    if (channel) {
      this.db.prepare('DELETE FROM logs WHERE channel = ?').run(channel);
      this.db.prepare('DELETE FROM metrics WHERE channel = ?').run(channel);
      this.db.prepare('DELETE FROM traces WHERE channel = ?').run(channel);
      this.logTallies.delete(channel);
    } else {
      this.db.run('DELETE FROM logs');
      this.db.run('DELETE FROM metrics');
      this.db.run('DELETE FROM traces');
      this.logTallies.clear();
    }
  }

  deleteChannel(channel: string): void {
    const runTransaction = this.db.transaction(() => {
      this.db.prepare('DELETE FROM logs WHERE channel = ?').run(channel);
      this.db.prepare('DELETE FROM metrics WHERE channel = ?').run(channel);
      this.db.prepare('DELETE FROM traces WHERE channel = ?').run(channel);
    });

    runTransaction();
    this.logTallies.delete(channel);
  }

  /** The channels with rows in `table`: one index seek per channel, no scan. */
  private channelsOf(table: RetainedTable): string[] {
    const channels: string[] = [];

    let next = this.db
      .prepare<{ channel: string | null }, []>(`SELECT MIN(channel) AS channel FROM ${table}`)
      .get();

    const after = this.db.prepare<{ channel: string | null }, string>(
      `SELECT MIN(channel) AS channel FROM ${table} WHERE channel > ?`,
    );

    while (next && next.channel !== null) {
      channels.push(next.channel);
      next = after.get(next.channel);
    }

    return channels;
  }

  /**
   * The rowid of the newest row of `channel` beyond its `max` newest ones (it
   * and every older row of the channel go), or null when the channel is within
   * its cap. Reads the `(channel)` index backward: no `COUNT(*)`, no sort.
   */
  private rowidBeyond(table: RetainedTable, channel: string, max: number): number | null {
    if (max <= 0) return null;

    const row = this.db
      .prepare<{ rowid: number }, [string, number]>(
        // `AS rowid`: metrics names its rowid `id`, and the column would come back under that name.
        `SELECT rowid AS rowid FROM ${table} WHERE channel = ? ORDER BY rowid DESC LIMIT 1 OFFSET ?`,
      )
      .get(channel, max);

    return row?.rowid ?? null;
  }

  private pruneIfNeeded(): void {
    // 1. Time-based Pruning (TTL) - extremely fast index-based deletion
    if (this.config.ttlMs > 0) {
      const cutoff = Date.now() - this.config.ttlMs;

      this.deleteLogsWhere('time < ?', cutoff);
      // metrics use unix nano
      this.db.prepare('DELETE FROM metrics WHERE time_unix_nano < ?').run(cutoff * 1_000_000);
      this.db.prepare('DELETE FROM traces WHERE start_time_ms < ?').run(cutoff);
    }

    // 2. Count-based pruning: each table has its own cap, applied to each
    // channel by itself, so a channel that writes a lot (or a table that fills
    // fast, like metrics) never pushes out another one's rows.
    const maxMetrics = this.config.maxMetrics ?? this.config.maxLogs;
    const maxTraces = this.config.maxTraces ?? this.config.maxLogs;

    for (const channel of this.channelsOf('logs')) {
      const oldestKept = this.rowidBeyond('logs', channel, this.config.maxLogs);

      if (oldestKept !== null)
        this.deleteLogsWhere('channel = ? AND rowid <= ?', channel, oldestKept);
    }

    for (const table of ['metrics', 'traces'] as const) {
      const max = table === 'metrics' ? maxMetrics : maxTraces;

      for (const channel of this.channelsOf(table)) {
        const oldestKept = this.rowidBeyond(table, channel, max);

        if (oldestKept !== null) {
          this.db
            .prepare(`DELETE FROM ${table} WHERE channel = ? AND rowid <= ?`)
            .run(channel, oldestKept);
        }
      }
    }

    // 3. Return pages freed by the deletes above back to the OS so the file
    // shrinks toward average (not peak) volume. No-op when auto_vacuum is off
    // (e.g. :memory:) or when there are no free pages to reclaim.
    if (this.config.path !== ':memory:') {
      this.db.run('PRAGMA incremental_vacuum');
    }
  }

  close(): void {
    console.log('[Database] Closing instance...');
    clearInterval(this.pruneTimer);
    clearInterval(this.flushTimer);
    this.flush(); // Final flush

    // true finalizes the prepared statements this class keeps; without it SQLite
    // leaves the connection open, and the file with it, until the process exits.
    if (this.readonlyDb !== this.db) this.readonlyDb.close(true);
    this.db.close(true);
    console.log('[Database] Connection closed successfully');
  }
}
