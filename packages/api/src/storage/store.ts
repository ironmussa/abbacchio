/**
 * What the server needs from a storage engine, and the types it speaks.
 *
 * Routes, `compare` and `bench` only know this interface, so an engine can be
 * replaced without touching them. It names operations, never SQL. An engine is
 * complete when it passes `tests/storage/store-contract.ts`.
 */
import type { LogEntry, MetricDataPoint, TraceSpan } from '../types.js';

/** A value an engine can return in a result column. */
type SqlCell = string | number | bigint | boolean | Uint8Array | null;

/** A result row of an arbitrary SELECT, keyed by column name. */
export interface SqlRow {
  [column: string]: SqlCell;
}

export interface QueryOpts {
  limit?: number;
  offset?: number;
  channel?: string;
  level?: number;
  levels?: string[];
  namespaces?: string[];
  search?: string;
  since?: number;
  until?: number;
  order?: 'asc' | 'desc';
}

export interface QueryResult {
  logs: LogEntry[];
  count: number;
  total: number;
  limit: number;
  offset: number;
}

/** Identifies one "run" of telemetry to compare: a channel, a version, or both, optionally bounded in time. */
export interface RunSelector {
  channel?: string;
  /** Matches the `service.version` resource attribute. */
  version?: string;
  /** Inclusive lower bound, Unix epoch milliseconds. */
  since?: number;
  /** Inclusive upper bound, Unix epoch milliseconds. */
  until?: number;
  /** Several inclusive [since, until] epoch-ms windows, OR-ed together (used by `abbacchio bench` rounds). */
  windows?: TimeWindow[];
}

export interface TimeWindow {
  since: number;
  until: number;
}

export interface SpanSample {
  durationMs: number;
  error: boolean;
}

export interface MetricSample {
  type: string;
  unit: string | null;
  value: number;
  count: number | null;
  bucketCounts: number[] | null;
  explicitBounds: number[] | null;
}

/** One stored data point of a metric, with the attributes it was recorded with. */
export interface MetricPoint {
  name: string;
  timeMs: number;
  value: number;
  attributes: Record<string, string | number | boolean>;
}

export interface VersionInfo {
  channel: string;
  version: string;
  spans: number;
  metricPoints: number;
  logs: number;
  firstSeen: number | null;
  lastSeen: number | null;
}

/** Observations selected for one side of a comparison. */
export interface SampleSet<T> {
  samples: T[];
  /** True when more rows matched than were returned. */
  truncated: boolean;
}

export interface SqlResult {
  columns: string[];
  rows: SqlRow[];
  rowCount: number;
  executionTimeMs: number;
  truncated: boolean;
}

export interface LogCounts {
  levels: Record<string, number>;
  namespaces: Record<string, number>;
  total: number;
}

export interface LogPage {
  logs: LogEntry[];
  hasMore: boolean;
}

/** An inclusive period, epoch ms, of one channel or of all of them. */
export interface TimeRange {
  channel?: string;
  since: number;
  until: number;
}

/** How much a channel sent in a period. */
export interface ChannelActivity {
  channel: string;
  logs: number;
  spans: number;
  /** Time of its oldest log or span in the period, epoch ms. */
  firstSeen: number;
}

/** A log of level error or above. */
export interface ErrorLog {
  time: number;
  level: number;
  msg: string;
  channel: string;
  namespace?: string;
  traceId?: string;
  /** The `service.version` resource attribute. */
  version?: string;
}

/** The durations of one span name in a period, in milliseconds. */
export interface SpanProfile {
  channel: string;
  name: string;
  count: number;
  errors: number;
  p50: number;
  p95: number;
  /** What the median, and the p95, of 90% of the shorter periods stayed within; null with too few spans. */
  usualHighP50: number | null;
  usualHighP95: number | null;
}

/** In how many buckets of time each span and metric name of a channel appears. */
export interface Occurrences {
  /** Buckets in which the channel sent any span or metric. */
  active: number;
  /** Only the names seen in one of the buckets asked for. */
  names: {
    name: string;
    source: 'span' | 'metric';
    total: number;
    /** The buckets asked for that it appears in. */
    hits: number[];
  }[];
}

/** Which logs a cursor read returns. */
export interface LogFilter {
  channel?: string;
  levels?: string[];
  namespaces?: string[];
  limit?: number;
}

/**
 * Inserts only queue: they return at once and the engine writes in batches.
 * Every read sees all the inserts made before it.
 */
export interface TelemetryStore {
  insertLogs(entries: LogEntry[]): void;
  insertMetrics(points: MetricDataPoint[]): void;
  insertSpans(spans: TraceSpan[]): void;

  queryLogs(opts?: QueryOpts): Promise<QueryResult>;
  /** Logs stored after `id`, oldest first. An id that no longer exists reads from the oldest log. */
  logsAfter(id: string, filter?: LogFilter): Promise<LogEntry[]>;
  /** The page of logs stored just before `id`, oldest first. */
  logsBefore(id: string, filter?: LogFilter): Promise<LogPage>;
  logCounts(channel?: string): Promise<LogCounts>;
  /** Channels that have logs, sorted. */
  channels(): Promise<string[]>;

  /** Durations of every span called `name` in the selected run. */
  spanSamples(name: string, run: RunSelector): Promise<SampleSet<SpanSample>>;
  /** Data points of the metric called `name` in the selected run. */
  metricSamples(name: string, run: RunSelector): Promise<SampleSet<MetricSample>>;
  /** Points of a channel whose metric name starts with `prefix`, from `sinceMs` on, oldest first. */
  metricPointsSince(
    channel: string,
    prefix: string,
    sinceMs: number,
  ): Promise<SampleSet<MetricPoint>>;
  /** Distinct span names in the selected run, most frequent first. */
  spanNames(run: RunSelector): Promise<string[]>;
  /** Distinct `service.version` values seen per channel. */
  versions(channel?: string): Promise<VersionInfo[]>;

  /** Channels with logs or spans in the period, sorted. */
  activity(range: TimeRange): Promise<ChannelActivity[]>;
  /** Logs of level error or above, newest first; the oldest are left out when there are too many. */
  errorLogs(range: TimeRange): Promise<SampleSet<ErrorLog>>;
  /** Every span name of the range summarized, as a whole and by periods of `periodMs`. */
  spanProfiles(range: TimeRange, periodMs: number): Promise<SpanProfile[]>;
  /** The same summary of every Gauge measured in milliseconds; its points never fail. */
  gaugeProfiles(range: TimeRange, periodMs: number): Promise<SpanProfile[]>;
  /** What the channel recorded in the given buckets, each `bucketMs` long and counted from the epoch. */
  occurrences(
    range: TimeRange & { channel: string },
    bucketMs: number,
    buckets: number[],
  ): Promise<Occurrences>;

  /** Runs one read-only SELECT in the engine's own SQL dialect; rejects anything else. */
  executeSql(sql: string): Promise<SqlResult>;

  /** Deletes the logs, metrics and spans of a channel, or all of them. */
  clear(channel?: string): Promise<void>;
  deleteChannel(channel: string): Promise<void>;
  /** Writes what is queued and releases the files. */
  close(): Promise<void>;
}
