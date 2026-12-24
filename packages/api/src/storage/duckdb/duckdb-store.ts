import type { LogEntry, MetricDataPoint, TraceSpan } from '../../types.js';
import { occurrencesSql, toOccurrences, type OccurrenceRow } from '../occurrences.js';
import { MIN_FOR_P50, MIN_FOR_P95, USUAL } from '../span-profiles.js';
import { DEFAULT_SQL_ROWS, toSqlResult } from '../sql-result.js';
import type {
  ChannelActivity,
  ErrorLog,
  LogCounts,
  LogFilter,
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
  TelemetryStore,
  TimeRange,
  VersionInfo,
} from '../store.js';
import { Archive } from './archive.js';
import {
  DuckDbFile,
  SELECT_STATEMENT,
  toCell,
  type Cell,
  type Param,
  type ReadSession,
} from './connection.js';
import { KINDS, type Kind } from './schema.js';

export interface DuckDbStoreOptions {
  /** Holds `telemetry.duckdb` and `archive/`. */
  directory: string;
  /** Size the Parquet archive may reach before its oldest days go. */
  maxArchiveBytes?: number;
  memoryLimit?: string;
  threads?: number;
}

const FLUSH_INTERVAL_MS = 100;
const MAX_QUEUED = 1000;
const MAINTENANCE_INTERVAL_MS = 3_600_000;
const FIRST_MAINTENANCE_MS = 60_000;

/** A day is archived once it has been over for this long. */
const HOT_MS = 86_400_000;

const SQL_TIMEOUT_MS = 30_000;

/** Upper bound on rows pulled into memory for one selection. */
const MAX_SAMPLES = 200_000;
const MAX_ERROR_LOGS = 50_000;

/** Last instant a JavaScript date can hold; a wrong clock must not break the archive. */
const MAX_TIME_MS = 8.64e15;

const NO_NAMESPACE = '(none)';
const VERSION = `json_extract_string(attributes, '$."service.version"')`;
const LOG_VERSION = `json_extract_string(data, '$."service.version"')`;
const DURATION = 'COALESCE(duration_ms, end_time_ms - start_time_ms)';

interface LogRow {
  seq: number;
  id: string;
  level: number;
  level_label: LogEntry['levelLabel'];
  time: number;
  msg: string;
  namespace: string | null;
  channel: string;
  data: string;
  trace_id: string | null;
  span_id: string | null;
  source: string | null;
  instance_id: string | null;
  source_verified: boolean;
}

function toLog(row: LogRow): LogEntry {
  return {
    id: row.id,
    level: row.level,
    levelLabel: row.level_label,
    time: row.time,
    msg: row.msg,
    namespace: row.namespace ?? undefined,
    channel: row.channel,
    data: JSON.parse(row.data),
    traceId: row.trace_id ?? undefined,
    spanId: row.span_id ?? undefined,
    source: row.source ?? undefined,
    instanceId: row.instance_id ?? undefined,
    sourceVerified: row.source_verified,
  };
}

const validTime = (ms: number) =>
  Number.isFinite(ms) && ms >= 0 && ms <= MAX_TIME_MS ? ms : Date.now();

/** Conditions joined with AND, and the values of their `?`, in order. */
class Where {
  private readonly conditions: string[] = [];
  readonly params: Param[] = [];

  add(condition: string, ...params: Param[]): this {
    this.conditions.push(condition);
    this.params.push(...params);

    return this;
  }

  equals(column: string, value: string | undefined): this {
    return value ? this.add(`${column} = ?`, value) : this;
  }

  logFilter({ channel, levels, namespaces }: LogFilter): this {
    this.equals('channel', channel);

    if (levels?.length) {
      this.add(`level_label IN (${levels.map(() => '?').join(', ')})`, ...levels);
    }

    if (namespaces?.length) {
      const marks = namespaces.map(() => '?').join(', ');

      this.add(`COALESCE(namespace, '${NO_NAMESPACE}') IN (${marks})`, ...namespaces);
    }

    return this;
  }

  /** Every word must appear somewhere in the message or the data. */
  search(text: string): this {
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const pattern = `%${word.replace(/[\\%_]/g, '\\$&')}%`;

      this.add(String.raw`(msg ILIKE ? ESCAPE '\' OR data ILIKE ? ESCAPE '\')`, pattern, pattern);
    }

    return this;
  }

  run(run: RunSelector, timeMs: string): this {
    this.equals('channel', run.channel);

    if (run.version) this.add(`${VERSION} = ?`, run.version);

    if (run.since !== undefined) this.add(`${timeMs} >= ?`, run.since);

    if (run.until !== undefined) this.add(`${timeMs} <= ?`, run.until);

    if (run.windows) {
      const periods = run.windows.map(() => `${timeMs} BETWEEN ? AND ?`);

      this.add(
        periods.length > 0 ? `(${periods.join(' OR ')})` : 'false',
        ...run.windows.flatMap((w) => [w.since, w.until]),
      );
    }

    return this;
  }

  toString(): string {
    return this.conditions.length > 0 ? `WHERE ${this.conditions.join(' AND ')}` : '';
  }
}

/** Rows of a table between two instants: files of other days are not opened. */
const between = (session: ReadSession, kind: Kind, since = -Infinity, until = Infinity) =>
  session.table(kind, (f) => f.maxTime >= since && f.minTime <= until);

function runTable(session: ReadSession, kind: Kind, { since, until, windows }: RunSelector) {
  const starts = windows?.map((w) => w.since) ?? [];
  const oldest = starts.length > 0 ? Math.min(...starts) : -Infinity;

  return between(session, kind, Math.max(since ?? -Infinity, oldest), until);
}

/** Summarizes the rows of `source`: channel, name, ms, failed and the period each belongs to. */
const profileDurations = (session: ReadSession, source: string, params: Param[]) =>
  session.all<SpanProfile>(
    `WITH durations AS (${source}), periods AS (
       SELECT channel, name, COUNT(*) AS n,
              quantile_disc(ms, 0.5) AS p50, quantile_disc(ms, 0.95) AS p95
       FROM durations GROUP BY channel, name, period
     ), usual AS (
       SELECT channel, name,
              quantile_disc(p50, ${USUAL}) FILTER (WHERE n >= ${MIN_FOR_P50}) AS "usualHighP50",
              quantile_disc(p95, ${USUAL}) FILTER (WHERE n >= ${MIN_FOR_P95}) AS "usualHighP95"
       FROM periods GROUP BY channel, name
     ), whole AS (
       SELECT channel, name, COUNT(*) AS count, COUNT(*) FILTER (WHERE failed) AS errors,
              quantile_disc(ms, 0.5) AS p50, quantile_disc(ms, 0.95) AS p95
       FROM durations GROUP BY channel, name
     )
     FROM whole JOIN usual USING (channel, name) ORDER BY channel, name`,
    params,
  );

const limited = <Row, T>(rows: Row[], limit: number, map: (row: Row) => T): SampleSet<T> => ({
  samples: rows.slice(0, limit).map(map),
  truncated: rows.length > limit,
});

/**
 * Recent days in DuckDB, older ones in Parquet files, read together.
 * See docs/storage-engines-plan.md.
 */
export class DuckDbStore implements TelemetryStore {
  private logs: Cell[][] = [];
  private metrics: Cell[][] = [];
  private spans: Cell[][] = [];
  private lastWrite: Promise<void> = Promise.resolve();
  private readonly timers: Array<ReturnType<typeof setInterval>>;

  private constructor(
    private readonly db: DuckDbFile,
    private readonly archive: Archive,
    private seq: number,
  ) {
    this.timers = [
      setInterval(() => void this.flush(), FLUSH_INTERVAL_MS),
      setInterval(() => this.maintainInBackground(), MAINTENANCE_INTERVAL_MS),
      setTimeout(() => this.maintainInBackground(), FIRST_MAINTENANCE_MS),
    ];
  }

  static async open(options: DuckDbStoreOptions): Promise<DuckDbStore> {
    const db = await DuckDbFile.open(options.directory, {
      memoryLimit: options.memoryLimit ?? '512MB',
      threads: options.threads ?? 2,
    });

    const archive = new Archive(db, {
      hotMs: HOT_MS,
      maxBytes: options.maxArchiveBytes ?? 20_000_000_000,
    });

    await archive.removeLeftovers();

    const [{ seq }] = await db.select<{ seq: number }>(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM (
         ${KINDS.map((kind) => `SELECT MAX(seq) AS seq FROM hot.${kind}`).join(' UNION ALL ')}
         UNION ALL SELECT MAX(max_seq) FROM hot.archive_files)`,
    );

    return new DuckDbStore(db, archive, seq);
  }

  // ──────── WRITES ────────

  insertLogs(entries: LogEntry[]): void {
    for (const e of entries) {
      this.logs.push([
        ++this.seq,
        e.id,
        e.level,
        e.levelLabel,
        validTime(e.time),
        e.msg,
        e.namespace || null,
        e.channel,
        JSON.stringify(e.data),
        e.traceId || null,
        e.spanId || null,
        e.source || null,
        e.instanceId || null,
        e.sourceVerified === true,
      ]);
    }

    this.flushIfFull(this.logs);
  }

  insertMetrics(points: MetricDataPoint[]): void {
    for (const m of points) {
      this.metrics.push([
        ++this.seq,
        m.name,
        m.description || null,
        m.unit || null,
        m.type,
        m.channel,
        validTime(m.timeUnixNano / 1_000_000) * 1_000_000,
        m.value,
        JSON.stringify(m.attributes),
        m.count ?? null,
        m.bucketCounts ? JSON.stringify(m.bucketCounts) : null,
        m.explicitBounds ? JSON.stringify(m.explicitBounds) : null,
      ]);
    }

    this.flushIfFull(this.metrics);
  }

  insertSpans(spans: TraceSpan[]): void {
    for (const s of spans) {
      this.spans.push([
        ++this.seq,
        s.traceId,
        s.spanId,
        s.parentSpanId || null,
        s.name,
        validTime(s.startTimeMs),
        validTime(s.endTimeMs),
        s.durationMs ?? null,
        s.channel,
        JSON.stringify(s.attributes),
        s.status?.code ?? null,
        s.status?.message ?? null,
      ]);
    }

    this.flushIfFull(this.spans);
  }

  private flushIfFull(queue: Cell[][]): void {
    if (queue.length >= MAX_QUEUED) void this.flush();
  }

  /** Resolves when everything queued so far is written. */
  private flush(): Promise<void> {
    const { logs, metrics, spans } = this;
    const rows = logs.length + metrics.length + spans.length;

    if (rows === 0) return this.lastWrite;

    this.logs = [];
    this.metrics = [];
    this.spans = [];

    this.lastWrite = this.db
      .write(async () => {
        await this.db.append('metrics', metrics);

        if (logs.length > 0) await this.writeLogs(logs);

        if (spans.length > 0) await this.writeSpans(spans);
      })
      .catch((err) => {
        console.error(`[Storage] ${rows} rows could not be written and are lost:`, err);
      });

    return this.lastWrite;
  }

  /** A log whose id is already stored is ignored. */
  private async writeLogs(rows: Cell[][]): Promise<void> {
    await this.db.append('logs', rows, true);
    await this.db.run(
      `INSERT INTO hot.logs FROM temp.staged_logs s
       WHERE NOT EXISTS (FROM hot.logs h WHERE h.id = s.id)
       QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY seq) = 1 ORDER BY seq`,
    );
    await this.db.run('DELETE FROM temp.staged_logs');
  }

  /** A span sent again replaces the one stored. */
  private async writeSpans(rows: Cell[][]): Promise<void> {
    await this.db.append('traces', rows, true);
    await this.db.run(
      `DELETE FROM hot.traces h USING temp.staged_traces s
       WHERE h.trace_id = s.trace_id AND h.span_id = s.span_id`,
    );
    await this.db.run(
      `INSERT INTO hot.traces FROM temp.staged_traces
       QUALIFY ROW_NUMBER() OVER (PARTITION BY trace_id, span_id ORDER BY seq DESC) = 1
       ORDER BY seq`,
    );
    await this.db.run('DELETE FROM temp.staged_traces');
  }

  /** For the import: rows in the order of the table's columns after `seq`, without looking for repeats. */
  async load(kind: Kind, rows: Cell[][]): Promise<void> {
    const numbered = rows.map((row) => [++this.seq, ...row]);

    await this.db.write(() => this.db.append(kind, numbered));
  }

  /** True when nothing was ever stored here. */
  get isEmpty(): boolean {
    return this.seq === 0;
  }

  // ──────── MAINTENANCE ────────

  /** Archives finished days and applies the size limit. Runs every hour by itself. */
  async maintain(now = Date.now()): Promise<void> {
    await this.flush();
    await this.archive.maintain(now);
  }

  private maintainInBackground(): void {
    this.maintain().catch((err) => {
      console.error('[Storage] Archiving failed; it will be tried again:', err);
    });
  }

  async clear(channel?: string): Promise<void> {
    await this.flush();
    await this.archive.clear(channel);
  }

  deleteChannel(channel: string): Promise<void> {
    return this.clear(channel);
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);

    await this.flush();
    await this.archive.idle();
    await this.db.close();
  }

  // ──────── LOGS ────────

  private async read<T>(work: (session: ReadSession) => Promise<T>): Promise<T> {
    await this.flush();

    return this.db.read(work);
  }

  queryLogs(opts: QueryOpts = {}): Promise<QueryResult> {
    const limit = Math.min(Math.max(opts.limit || 100, 1), 10_000);
    const offset = Math.max(opts.offset || 0, 0);
    const order = opts.order === 'asc' ? 'ASC' : 'DESC';
    const where = new Where().logFilter(opts).search(opts.search ?? '');

    if (opts.level !== undefined) where.add('level >= ?', opts.level);

    if (opts.since !== undefined) where.add('time >= ?', opts.since);

    if (opts.until !== undefined) where.add('time <= ?', opts.until);

    return this.read(async (session) => {
      const from = `FROM ${between(session, 'logs', opts.since, opts.until)} ${where}`;

      const [{ total }] = await session.all<{ total: number }>(
        `SELECT COUNT(*) AS total ${from}`,
        where.params,
      );

      const rows = await session.all<LogRow>(
        `SELECT * ${from} ORDER BY time ${order}, seq ${order} LIMIT ${limit} OFFSET ${offset}`,
        where.params,
      );

      return { logs: rows.map(toLog), count: rows.length, total, limit, offset };
    });
  }

  /** Position of a log in the order of arrival. Cursors are nearly always recent. */
  private async seqOf(session: ReadSession, id: string): Promise<number | null> {
    for (const table of ['hot.logs', session.archive('logs')]) {
      if (!table) continue;

      const [row] = await session.all<{ seq: number }>(`SELECT seq FROM ${table} WHERE id = ?`, [
        id,
      ]);

      if (row) return row.seq;
    }

    return null;
  }

  logsAfter(id: string, filter: LogFilter = {}): Promise<LogEntry[]> {
    return this.read(async (session) => {
      const after = (await this.seqOf(session, id)) ?? 0;
      const where = new Where().add('seq > ?', after).logFilter(filter);

      const rows = await session.all<LogRow>(
        `SELECT * FROM ${session.table('logs', (f) => f.maxSeq > after)} ${where}
         ORDER BY time, seq LIMIT ${filter.limit ?? 500}`,
        where.params,
      );

      return rows.map(toLog);
    });
  }

  logsBefore(id: string, filter: LogFilter = {}): Promise<LogPage> {
    const limit = filter.limit ?? 500;

    return this.read(async (session) => {
      const before = await this.seqOf(session, id);

      if (before === null) return { logs: [], hasMore: false };

      const where = new Where().add('seq < ?', before).logFilter(filter);

      const rows = await session.all<LogRow>(
        `SELECT * FROM ${session.table('logs')} ${where} ORDER BY seq DESC LIMIT ${limit + 1}`,
        where.params,
      );

      return { logs: rows.slice(0, limit).reverse().map(toLog), hasMore: rows.length > limit };
    });
  }

  logCounts(channel?: string): Promise<LogCounts> {
    const where = new Where().equals('channel', channel);

    return this.read(async (session) => {
      const rows = await session.all<{ level: string; namespace: string; count: number }>(
        `SELECT level_label AS level, COALESCE(namespace, '${NO_NAMESPACE}') AS namespace,
                COUNT(*) AS count
         FROM ${session.table('logs')} ${where} GROUP BY 1, 2 ORDER BY 1, 2`,
        where.params,
      );

      const counts: LogCounts = { levels: {}, namespaces: {}, total: 0 };

      for (const { level, namespace, count } of rows) {
        counts.levels[level] = (counts.levels[level] ?? 0) + count;
        counts.namespaces[namespace] = (counts.namespaces[namespace] ?? 0) + count;
        counts.total += count;
      }

      return counts;
    });
  }

  channels(): Promise<string[]> {
    return this.read(async (session) => {
      const rows = await session.all<{ channel: string }>(
        `SELECT DISTINCT channel FROM ${session.table('logs')} ORDER BY channel`,
      );

      return rows.map((r) => r.channel);
    });
  }

  // ──────── SPANS AND METRICS ────────

  spanSamples(name: string, run: RunSelector): Promise<SampleSet<SpanSample>> {
    const where = new Where().add('name = ?', name).run(run, 'start_time_ms');

    return this.read(async (session) => {
      const rows = await session.all<SpanSample>(
        `SELECT ${DURATION} AS "durationMs", COALESCE(status_code = 2, false) AS error
         FROM ${runTable(session, 'traces', run)} ${where}
         ORDER BY start_time_ms DESC, seq DESC LIMIT ${MAX_SAMPLES + 1}`,
        where.params,
      );

      return limited(rows, MAX_SAMPLES, (row) => row);
    });
  }

  metricSamples(name: string, run: RunSelector): Promise<SampleSet<MetricSample>> {
    const where = new Where().add('name = ?', name).run(run, '(time_unix_nano / 1000000)');

    interface Row extends Pick<MetricSample, 'type' | 'unit' | 'value' | 'count'> {
      buckets: string | null;
      bounds: string | null;
    }

    return this.read(async (session) => {
      const rows = await session.all<Row>(
        `SELECT type, unit, value, count, bucket_counts AS buckets, explicit_bounds AS bounds
         FROM ${runTable(session, 'metrics', run)} ${where}
         ORDER BY time_unix_nano DESC LIMIT ${MAX_SAMPLES + 1}`,
        where.params,
      );

      return limited(rows, MAX_SAMPLES, ({ buckets, bounds, ...row }) => ({
        ...row,
        bucketCounts: buckets === null ? null : JSON.parse(buckets),
        explicitBounds: bounds === null ? null : JSON.parse(bounds),
      }));
    });
  }

  metricPointsSince(
    channel: string,
    prefix: string,
    sinceMs: number,
  ): Promise<SampleSet<MetricPoint>> {
    return this.read(async (session) => {
      const rows = await session.all<{
        name: string;
        time: number;
        value: number;
        attributes: string;
      }>(
        `SELECT name, time_unix_nano AS time, value, attributes
         FROM ${between(session, 'metrics', sinceMs)}
         WHERE channel = ? AND time_unix_nano >= ? AND starts_with(name, ?)
         ORDER BY time_unix_nano DESC LIMIT ${MAX_SAMPLES + 1}`,
        [channel, sinceMs * 1_000_000, prefix],
      );

      const { samples, truncated } = limited(rows, MAX_SAMPLES, (r) => ({
        name: r.name,
        timeMs: r.time / 1_000_000,
        value: r.value,
        attributes: JSON.parse(r.attributes),
      }));

      return { samples: samples.reverse(), truncated };
    });
  }

  spanNames(run: RunSelector): Promise<string[]> {
    const where = new Where().run(run, 'start_time_ms');

    return this.read(async (session) => {
      const rows = await session.all<{ name: string }>(
        `SELECT name FROM ${runTable(session, 'traces', run)} ${where}
         GROUP BY name ORDER BY COUNT(*) DESC, name`,
        where.params,
      );

      return rows.map((r) => r.name);
    });
  }

  versions(channel?: string): Promise<VersionInfo[]> {
    const where = new Where().equals('channel', channel);

    const source = (table: string, version: string, time: string, field: string) =>
      `SELECT channel, ${version} AS version, ${time} AS time, '${field}' AS field
       FROM ${table} ${where}`;

    return this.read((session) =>
      session.all<VersionInfo>(
        `SELECT channel, version,
                COUNT(*) FILTER (WHERE field = 'spans') AS spans,
                COUNT(*) FILTER (WHERE field = 'metrics') AS "metricPoints",
                COUNT(*) FILTER (WHERE field = 'logs') AS logs,
                MIN(time) AS "firstSeen", MAX(time) AS "lastSeen"
         FROM (${[
           source(session.table('traces'), VERSION, 'start_time_ms', 'spans'),
           source(session.table('metrics'), VERSION, 'time_unix_nano // 1000000', 'metrics'),
           source(session.table('logs'), LOG_VERSION, 'time', 'logs'),
         ].join(' UNION ALL ')})
         WHERE version IS NOT NULL
         GROUP BY channel, version ORDER BY "lastSeen" DESC, channel, version`,
        [...where.params, ...where.params, ...where.params],
      ),
    );
  }

  // ──────── PERIODS ────────

  activity({ channel, since, until }: TimeRange): Promise<ChannelActivity[]> {
    const logs = new Where().add('time BETWEEN ? AND ?', since, until).equals('channel', channel);

    const spans = new Where()
      .add('start_time_ms BETWEEN ? AND ?', since, until)
      .equals('channel', channel);

    return this.read((session) =>
      session.all<ChannelActivity>(
        `SELECT channel, COUNT(*) FILTER (WHERE is_log) AS logs,
                COUNT(*) FILTER (WHERE NOT is_log) AS spans, MIN(time) AS "firstSeen"
         FROM (
           SELECT channel, time, true AS is_log FROM ${between(session, 'logs', since, until)} ${logs}
           UNION ALL
           SELECT channel, start_time_ms, false FROM ${between(session, 'traces', since, until)} ${spans}
         ) GROUP BY channel ORDER BY channel`,
        [...logs.params, ...spans.params],
      ),
    );
  }

  errorLogs({ channel, since, until }: TimeRange): Promise<SampleSet<ErrorLog>> {
    const where = new Where()
      .add('level >= 50 AND time BETWEEN ? AND ?', since, until)
      .equals('channel', channel);

    type Row = Pick<LogRow, 'time' | 'level' | 'msg' | 'channel' | 'namespace' | 'trace_id'> & {
      version: string | null;
    };

    return this.read(async (session) => {
      const rows = await session.all<Row>(
        `SELECT time, level, msg, channel, namespace, trace_id, ${LOG_VERSION} AS version
         FROM ${between(session, 'logs', since, until)} ${where}
         ORDER BY time DESC, seq DESC LIMIT ${MAX_ERROR_LOGS + 1}`,
        where.params,
      );

      return limited(rows, MAX_ERROR_LOGS, (r) => ({
        time: r.time,
        level: r.level,
        msg: r.msg,
        channel: r.channel,
        namespace: r.namespace ?? undefined,
        traceId: r.trace_id ?? undefined,
        version: r.version ?? undefined,
      }));
    });
  }

  spanProfiles({ channel, since, until }: TimeRange, periodMs: number): Promise<SpanProfile[]> {
    const where = new Where()
      .add('start_time_ms BETWEEN ? AND ?', since, until)
      .equals('channel', channel);

    return this.read((session) =>
      profileDurations(
        session,
        `SELECT channel, name, ${DURATION} AS ms, COALESCE(status_code = 2, false) AS failed,
                start_time_ms // ${Math.trunc(periodMs)} AS period
         FROM ${between(session, 'traces', since, until)} ${where}`,
        where.params,
      ),
    );
  }

  gaugeProfiles({ channel, since, until }: TimeRange, periodMs: number): Promise<SpanProfile[]> {
    const where = new Where()
      .add(`type = 'Gauge' AND unit = 'ms'`)
      .add('time_unix_nano BETWEEN ? AND ?', since * 1_000_000, until * 1_000_000)
      .equals('channel', channel);

    return this.read((session) =>
      profileDurations(
        session,
        `SELECT channel, name, value AS ms, false AS failed,
                time_unix_nano // ${Math.trunc(periodMs) * 1_000_000} AS period
         FROM ${between(session, 'metrics', since, until)} ${where}`,
        where.params,
      ),
    );
  }

  occurrences(
    { channel, since, until }: TimeRange & { channel: string },
    bucketMs: number,
    buckets: number[],
  ): Promise<Occurrences> {
    return this.read(async (session) => {
      const tables = {
        traces: between(session, 'traces', since, until),
        metrics: between(session, 'metrics', since, until),
      };

      const rows = await session.all<OccurrenceRow>(
        occurrencesSql(tables, '//', bucketMs, buckets),
        [channel, since, until, channel, since * 1_000_000, until * 1_000_000],
      );

      return toOccurrences(rows);
    });
  }

  // ──────── FREE SQL ────────

  /**
   * The read-only transaction is what keeps a query from writing: DuckDB takes
   * `WITH x AS (DELETE ...) SELECT` for a SELECT.
   */
  async executeSql(sql: string): Promise<SqlResult> {
    return this.read(async ({ connection }) => {
      const statements = await connection.extractStatements(sql).catch((err) => {
        // Empty text makes the driver throw something meaningless.
        throw sql.trim() ? err : new Error('Only SELECT queries are allowed');
      });

      if (statements.count > 1) throw new Error('Only a single statement is allowed');

      if (statements.count === 0) throw new Error('Only SELECT queries are allowed');

      const statement = await statements.prepare(0);

      if (statement.statementType !== SELECT_STATEMENT) {
        throw new Error('Only SELECT queries are allowed');
      }

      const start = performance.now();
      const timeout = setTimeout(() => connection.interrupt(), SQL_TIMEOUT_MS);

      try {
        const reader = await statement.streamAndReadUntil(DEFAULT_SQL_ROWS);
        const columns = reader.deduplicatedColumnNames();

        const rows = reader
          .getRows()
          .slice(0, DEFAULT_SQL_ROWS)
          .map((row): SqlRow => {
            return Object.fromEntries(row.map((value, i) => [columns[i], toCell(value)]));
          });

        return toSqlResult(columns, rows, start);
      } finally {
        clearTimeout(timeout);
      }
    });
  }
}
