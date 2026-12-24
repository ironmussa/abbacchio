import { LogDatabase, type DatabaseConfig } from '../lib/database.js';
import type { LogEntry, MetricDataPoint, TraceSpan } from '../types.js';
import type { LogFilter, QueryOpts, RunSelector, TelemetryStore, TimeRange } from './store.js';

/**
 * The SQLite engine. `LogDatabase` is synchronous; its methods run here inside
 * async ones, so a failure reaches the caller as a rejection.
 */
export class SqliteStore implements TelemetryStore {
  private readonly db: LogDatabase;

  constructor(config: Partial<DatabaseConfig> = {}) {
    this.db = new LogDatabase(config);
  }

  /** The database with everything queued already written: reads see it and deletes reach it. */
  private written(): LogDatabase {
    this.db.flush();

    return this.db;
  }

  insertLogs(entries: LogEntry[]): void {
    this.db.insertBatch(entries);
  }

  insertMetrics(points: MetricDataPoint[]): void {
    this.db.queueMetricBatch(points);
  }

  insertSpans(spans: TraceSpan[]): void {
    this.db.queueSpanBatch(spans);
  }

  async queryLogs(opts?: QueryOpts) {
    return this.written().query(opts);
  }

  async logsAfter(id: string, { channel, limit, levels, namespaces }: LogFilter = {}) {
    return this.written().queryAfterId(id, channel, limit, levels, namespaces);
  }

  async logsBefore(id: string, { channel, limit, levels, namespaces }: LogFilter = {}) {
    return this.written().queryBeforeId(id, channel, limit, levels, namespaces);
  }

  async logCounts(channel?: string) {
    return this.written().getCounts(channel);
  }

  async channels() {
    return this.written().getChannels();
  }

  async spanSamples(name: string, run: RunSelector) {
    return this.written().selectSpanSamples(name, run);
  }

  async metricSamples(name: string, run: RunSelector) {
    return this.written().selectMetricSamples(name, run);
  }

  async metricPointsSince(channel: string, prefix: string, sinceMs: number) {
    return this.written().selectMetricPointsSince(channel, prefix, sinceMs);
  }

  async spanNames(run: RunSelector) {
    return this.written().listSpanNames(run);
  }

  async versions(channel?: string) {
    return this.written().listVersions(channel);
  }

  async activity(range: TimeRange) {
    return this.written().selectActivity(range);
  }

  async errorLogs(range: TimeRange) {
    return this.written().selectErrorLogs(range);
  }

  async spanProfiles(range: TimeRange, periodMs: number) {
    return this.written().selectSpanProfiles(range, periodMs);
  }

  async gaugeProfiles(range: TimeRange, periodMs: number) {
    return this.written().selectGaugeProfiles(range, periodMs);
  }

  async occurrences(range: TimeRange & { channel: string }, bucketMs: number, buckets: number[]) {
    return this.written().selectOccurrences(range, bucketMs, buckets);
  }

  async executeSql(sql: string) {
    return this.written().executeSql(sql);
  }

  async clear(channel?: string) {
    this.written().clear(channel);
  }

  async deleteChannel(channel: string) {
    this.written().deleteChannel(channel);
  }

  async close() {
    this.db.close();
  }
}
