import os from 'node:os';

import {
  FlowControl,
  SignalBuffer,
  buildLogsPayload,
  buildMetricsPayload,
  buildResourceAttributes,
  buildSpansPayload,
  isBoolean,
  isNumber,
  isString,
  postOtlp,
  resolveEndpoint,
  wrapMetrics,
  type MetricRecord,
  type Attributes,
  type OtlpAnyValue,
  type OtlpHistogramDataPoint,
  type OtlpKeyValue,
  type OtlpMetric,
  type OtlpMetricsPayload,
  type OtlpPayload,
  type PayloadContext,
  type SpanRecord,
} from '@abbacchio/otlp-core';

import { readOtelEnv } from './otel-env.js';
import { activeTrace } from './trace-context.js';

export type { MetricRecord, SpanRecord } from '@abbacchio/otlp-core';

interface EmitterIdentity {
  source: string | undefined;
  instanceId: string | undefined;
}

/** Best-effort default emitter identity for a Node/Bun process. */
function defaultIdentity(): EmitterIdentity {
  try {
    const hostname = os.hostname();
    const pid = typeof process !== 'undefined' ? process.pid : undefined;

    return {
      source: hostname || undefined,
      instanceId: hostname && pid !== undefined ? `${hostname}:${pid}` : hostname || undefined,
    };
  } catch {
    return { source: undefined, instanceId: undefined };
  }
}

/**
 * Convert a flat Record to OTLP KeyValue[] attributes.
 */
function toOtlpAttributes(obj: Attributes): OtlpKeyValue[] {
  const attrs: OtlpKeyValue[] = [];

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined || val === null) continue;
    attrs.push({ key, value: toOtlpAnyValue(val) });
  }

  return attrs;
}

// Attribute values are arbitrary by design; this is where they are decoded.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- decoding boundary, see above
function toOtlpAnyValue(val: unknown): OtlpAnyValue {
  if (isString(val)) return { stringValue: val };

  if (isNumber(val)) {
    return Number.isInteger(val) ? { intValue: val } : { doubleValue: val };
  }

  if (isBoolean(val)) return { boolValue: val };

  return { stringValue: stringifyValue(val) };
}

/**
 * Serialize a nested value as JSON so objects keep their content instead of
 * becoming "[object Object]". Errors keep their name, message and stack, which
 * JSON.stringify would drop; values JSON cannot encode fall back to String().
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- part of the decoding boundary above
function stringifyValue(val: unknown): string {
  const value =
    val instanceof Error ? { name: val.name, message: val.message, stack: val.stack } : val;

  try {
    return JSON.stringify(value) ?? String(val);
  } catch {
    return String(val);
  }
}

export interface AbbacchioClientOptions {
  /**
   * Base URL of the OTLP server (e.g. "http://localhost:4000"). Logs go to {endpoint}/v1/logs.
   * Defaults to $OTEL_EXPORTER_OTLP_ENDPOINT, then http://localhost:4000.
   */
  endpoint?: string;
  /** @deprecated Use `endpoint` instead. If set, used as the full URL for log ingestion. */
  url?: string;
  /**
   * Service name — maps to OTLP resource attribute `service.name` (the Abbacchio channel).
   * Defaults to $OTEL_SERVICE_NAME, then `service.name` in $OTEL_RESOURCE_ATTRIBUTES, then 'default'.
   */
  serviceName?: string;
  /**
   * Self-declared emitter label sent on every request via the `X-Source` header.
   * Defaults to the OS hostname. Note: identity is NOT cryptographically verified.
   */
  source?: string;
  /**
   * Self-declared unique instance id sent via the `X-Instance-Id` header.
   * Defaults to `<hostname>:<pid>`.
   */
  instanceId?: string;
  /**
   * Additional OTLP resource attributes, e.g. `{ 'service.version': '1.2.3' }`.
   * Merged over $OTEL_RESOURCE_ATTRIBUTES (these win on conflicts).
   */
  resourceAttributes?: Record<string, string>;
  /** Number of log records to batch before sending. Defaults to 10 */
  batchSize?: number;
  /** Interval in ms between flushes. Defaults to 1000 */
  interval?: number;
  /** Additional headers to send with requests. Merged over $OTEL_EXPORTER_OTLP_HEADERS. */
  headers?: Record<string, string>;
  /**
   * Read the standard OTEL_* environment variables (OTEL_EXPORTER_OTLP_ENDPOINT,
   * OTEL_SERVICE_NAME, OTEL_RESOURCE_ATTRIBUTES, OTEL_EXPORTER_OTLP_HEADERS,
   * OTEL_SDK_DISABLED) as defaults for the options above. Defaults to true.
   */
  readEnv?: boolean;
  /** Whether to send data to the server. Defaults to true */
  enabled?: boolean;
  /**
   * Max records held per buffer (logs/metrics/histograms/spans) before excess
   * is dropped instead of buffered. Bounds memory under a runaway producer.
   * Defaults to 10000.
   */
  maxBufferSize?: number;
  /**
   * Max data points accepted per second across all signals (intake throttle).
   * Protects the server from a producer that emits one point per streamed line
   * (e.g. ffprobe progress). Excess is dropped locally with a throttled warning.
   * Set to 0 to disable. Defaults to 2000.
   */
  maxPointsPerSecond?: number;
}

/**
 * A log entry in the format the transports produce before OTLP conversion.
 */
export interface LogRecord extends Attributes {
  /** The operation the log belongs to. Filled in from the active one when left out. */
  traceId?: string;
  spanId?: string;
  level?: number;
  msg?: string;
  message?: string;
  time?: number;
}

/** Taken when the log is written: by the time the batch is sent, the operation is another. */
function withActiveTrace(log: LogRecord): LogRecord {
  if (log.traceId !== undefined) return log;

  const trace = activeTrace();

  return trace ? { ...log, ...trace } : log;
}

/**
 * A histogram data point to send via OTLP.
 *
 * Each record is a single observation. The client accumulates observations
 * into OTLP Histogram data points (with explicit bucket boundaries) on flush.
 */
export interface HistogramRecord {
  name: string;
  description?: string;
  unit?: string;
  /** The observed value (e.g. request duration in ms) */
  value: number;
  attributes?: Attributes;
  /**
   * Explicit bucket boundaries. Defaults to a standard latency distribution:
   * [5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 10000]
   */
  explicitBounds?: number[];
}

interface HistogramGroup {
  records: HistogramRecord[];
  bounds: number[];
}

/** Group observations by name + attributes; each group becomes one data point. */
function groupHistograms(records: HistogramRecord[], defaultBounds: number[]): HistogramGroup[] {
  const groups = new Map<string, HistogramGroup>();

  for (const r of records) {
    const key = JSON.stringify({ name: r.name, attributes: r.attributes });
    let group = groups.get(key);

    if (!group) {
      group = { records: [], bounds: r.explicitBounds || defaultBounds };
      groups.set(key, group);
    }

    group.records.push(r);
  }

  return [...groups.values()];
}

/** Count, sum, min, max and bucket counts of a non-empty group of observations. */
function histogramDataPoint({ records, bounds }: HistogramGroup): OtlpHistogramDataPoint {
  const bucketCounts = Array.from({ length: bounds.length + 1 }, () => 0);
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;

  for (const { value } of records) {
    sum += value;
    min = Math.min(min, value);
    max = Math.max(max, value);

    // The last bucket holds values above every bound
    const bucket = bounds.findIndex((bound) => value <= bound);
    bucketCounts[bucket === -1 ? bounds.length : bucket]++;
  }

  return {
    timeUnixNano: String(Date.now() * 1_000_000),
    count: records.length,
    sum,
    min,
    max,
    bucketCounts: bucketCounts.map(String),
    explicitBounds: bounds,
    attributes: records[0].attributes ? toOtlpAttributes(records[0].attributes) : [],
  };
}

/**
 * OTLP-native HTTP client for Abbacchio.
 * Sends logs to POST /v1/logs, metrics to POST /v1/metrics, traces to POST /v1/traces.
 */
export class AbbacchioClient {
  private static SCOPE = '@abbacchio/transport';

  private endpoint: string;
  private serviceName: string;
  private source?: string;
  private instanceId?: string;
  private resourceAttributes: Record<string, string>;
  private batchSize: number;
  private interval: number;
  private headers: Record<string, string>;
  private enabled: boolean;
  private flow: FlowControl;
  private closed = false;

  private logs: SignalBuffer<LogRecord>;
  private metrics: SignalBuffer<MetricRecord>;
  private histograms: SignalBuffer<HistogramRecord>;
  private spans: SignalBuffer<SpanRecord>;

  constructor(options: AbbacchioClientOptions = {}) {
    // Standard OTEL_* environment variables fill in whatever the options leave unset.
    const env = options.readEnv === false ? undefined : readOtelEnv();

    // A legacy `url` option still wins over the environment.
    this.endpoint = resolveEndpoint({
      url: options.url,
      endpoint: options.endpoint || (options.url ? undefined : env?.endpoint),
    });
    this.serviceName = options.serviceName || env?.serviceName || 'default';
    const fallback = defaultIdentity();
    this.source = options.source ?? fallback.source;
    this.instanceId = options.instanceId ?? fallback.instanceId;
    this.resourceAttributes = { ...env?.resourceAttributes, ...options.resourceAttributes };
    this.batchSize = options.batchSize || 10;
    this.interval = options.interval || 1000;
    this.headers = { ...env?.headers, ...options.headers };
    this.enabled = options.enabled ?? !env?.disabled;

    this.flow = new FlowControl({
      maxBufferSize: options.maxBufferSize ?? 10000,
      maxPointsPerSecond: options.maxPointsPerSecond ?? 2000,
    });

    this.logs = this.buffer((batch) =>
      this.post('/v1/logs', () => buildLogsPayload(batch, this.payloadContext())),
    );
    this.metrics = this.buffer((batch) =>
      this.post('/v1/metrics', () => buildMetricsPayload(batch, this.payloadContext())),
    );
    this.histograms = this.buffer((batch) =>
      this.post('/v1/metrics', () => this.encodeHistograms(batch)),
    );
    this.spans = this.buffer((batch) =>
      this.post('/v1/traces', () => buildSpansPayload(batch, this.payloadContext())),
    );
  }

  private buffer<T>(send: (batch: T[]) => Promise<boolean>): SignalBuffer<T> {
    return new SignalBuffer<T>({
      flow: this.flow,
      batchSize: () => this.batchSize,
      send,
      armTimer: (fn, retry) => this.armTimer(fn, retry),
      isClosed: () => this.closed,
    });
  }

  /**
   * Arm a flush timer. Retries after a 429 are unref'd so a server that keeps
   * rate-limiting cannot hold the host process open; ordinary flushes stay
   * ref'd so a script that logs and exits still delivers its last batch.
   */
  private armTimer(fn: () => void, retry: boolean): ReturnType<typeof setTimeout> {
    const timer = setTimeout(fn, this.interval);

    if (retry) timer.unref?.();

    return timer;
  }

  /** Change the service name dynamically */
  setServiceName(name: string): void {
    this.serviceName = name;
  }

  /** Get the current service name */
  getServiceName(): string {
    return this.serviceName;
  }

  /** Enable sending data to the server */
  enable(): void {
    this.enabled = true;
  }

  /** Disable sending data to the server. Data will be silently dropped. */
  disable(): void {
    this.enabled = false;
  }

  /** Check if the client is currently enabled */
  isEnabled(): boolean {
    return this.enabled;
  }

  // ─── Logs ──────────────────────────────────────────

  /** Add a log record to the buffer */
  add(log: LogRecord): void {
    if (this.enabled) this.logs.add(withActiveTrace(log));
  }

  /** Add multiple log records at once */
  addBatch(logs: LogRecord[]): void {
    if (this.enabled) this.logs.addAll(logs.map(withActiveTrace));
  }

  /** Send logs immediately without batching */
  async send(records: LogRecord[]): Promise<void> {
    if (!this.enabled) return;

    const logs = records.map(withActiveTrace);

    if (this.flow.isPaused()) {
      this.addBatch(logs);

      return;
    }

    if (await this.post('/v1/logs', () => buildLogsPayload(logs, this.payloadContext()))) {
      this.logs.retryLater(logs);
    }
  }

  async flushLogs(force = false): Promise<void> {
    await this.logs.flush(force);
  }

  // ─── Metrics ───────────────────────────────────────

  /** Add a metric data point to the buffer */
  addMetric(metric: MetricRecord): void {
    // Stamped now: points sent together did not happen together.
    if (this.enabled) this.metrics.add({ time: Date.now(), ...metric });
  }

  async flushMetrics(force = false): Promise<void> {
    await this.metrics.flush(force);
  }

  // ─── Histograms ─────────────────────────────────────

  private static DEFAULT_BOUNDS = [5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 10000];

  /** Add a histogram observation to the buffer */
  addHistogram(record: HistogramRecord): void {
    if (this.enabled) this.histograms.add(record);
  }

  async flushHistograms(force = false): Promise<void> {
    await this.histograms.flush(force);
  }

  /** Aggregate observations into one OTLP histogram data point per name + attributes. */
  private encodeHistograms(records: HistogramRecord[]): OtlpMetricsPayload {
    const otlpMetrics = groupHistograms(records, AbbacchioClient.DEFAULT_BOUNDS).map(
      (group): OtlpMetric => {
        const first = group.records[0];

        return {
          name: first.name,
          description: first.description || '',
          unit: first.unit || '',
          histogram: {
            dataPoints: [histogramDataPoint(group)],
            aggregationTemporality: 1, // DELTA
          },
        };
      },
    );

    return wrapMetrics(otlpMetrics, this.payloadContext());
  }

  // ─── Traces ────────────────────────────────────────

  /** Add a trace span to the buffer */
  addSpan(span: SpanRecord): void {
    if (this.enabled) this.spans.add(span);
  }

  async flushSpans(force = false): Promise<void> {
    await this.spans.flush(force);
  }

  // ─── Shared ────────────────────────────────────────

  /** Flush all buffers and close the client */
  async flush(): Promise<void> {
    await Promise.all([
      this.flushLogs(),
      this.flushMetrics(),
      this.flushHistograms(),
      this.flushSpans(),
    ]);
  }

  /**
   * Close the client and flush any remaining data. Sends even while paused by
   * a 429: a deferred timer would never fire once the host process exits.
   */
  async close(): Promise<void> {
    this.closed = true;

    for (const buffer of [this.logs, this.metrics, this.histograms, this.spans])
      buffer.cancelTimer();

    await Promise.all([
      this.flushLogs(true),
      this.flushMetrics(true),
      this.flushHistograms(true),
      this.flushSpans(true),
    ]);
  }

  private payloadContext(): PayloadContext {
    return {
      resource: buildResourceAttributes(this.serviceName, this.resourceAttributes),
      scope: AbbacchioClient.SCOPE,
      toAttributes: toOtlpAttributes,
    };
  }

  /** Returns true when the server rate-limited the request (429). */
  private post(path: string, buildPayload: () => OtlpPayload): Promise<boolean> {
    return postOtlp({
      endpoint: this.endpoint,
      path,
      buildPayload,
      headers: this.headers,
      source: this.source,
      instanceId: this.instanceId,
      flow: this.flow,
    });
  }
}

/**
 * Create a new Abbacchio OTLP client instance
 */
export function createClient(options?: AbbacchioClientOptions): AbbacchioClient {
  return new AbbacchioClient(options);
}
