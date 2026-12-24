/**
 * Browser HTTP client for Abbacchio (OTLP native)
 * Sends logs to POST /v1/logs, metrics to POST /v1/metrics, traces to POST /v1/traces
 */

import {
  FlowControl,
  SignalBuffer,
  buildLogsPayload,
  buildMetricsPayload,
  buildResourceAttributes,
  buildSpansPayload,
  endpointFromUrl,
  isBoolean,
  isNumber,
  isString,
  postOtlp,
  resolveEndpoint,
  type Attributes,
  type MetricRecord,
  type OtlpAnyValue,
  type OtlpKeyValue,
  type OtlpPayload,
  type PayloadContext,
  type SpanRecord,
} from '@abbacchio/otlp-core';

export type { MetricRecord, SpanRecord } from '@abbacchio/otlp-core';

// Attribute values are arbitrary by design; this is where they are decoded.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- decoding boundary, see above
function toOtlpAnyValue(val: unknown): OtlpAnyValue {
  if (isString(val)) {
    return { stringValue: val.length > 2000 ? val.substring(0, 2000) + '...[TRUNCATED]' : val };
  }

  if (isNumber(val)) {
    return Number.isInteger(val) ? { intValue: val } : { doubleValue: val };
  }

  if (isBoolean(val)) return { boolValue: val };

  if (val === null || val === undefined) return { stringValue: '' };

  // For objects/arrays, JSON.stringify
  try {
    const str = JSON.stringify(val);

    return { stringValue: str.length > 2000 ? str.substring(0, 2000) + '...[TRUNCATED]' : str };
  } catch {
    const str = String(val);

    return { stringValue: str.length > 2000 ? str.substring(0, 2000) + '...[TRUNCATED]' : str };
  }
}

function toOtlpAttributes(obj: Attributes): OtlpKeyValue[] {
  const attrs: OtlpKeyValue[] = [];

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    attrs.push({ key, value: toOtlpAnyValue(val) });
  }

  return attrs;
}

const INSTANCE_ID_STORAGE_KEY = 'abbacchio_instance_id';

/**
 * Return a stable per-browser instance id, persisted in localStorage so it
 * survives reloads. Falls back to an ephemeral id when storage is unavailable.
 */
function defaultBrowserInstanceId(): string | undefined {
  const random = () => 'web-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  try {
    if (typeof localStorage === 'undefined') return random();
    let id = localStorage.getItem(INSTANCE_ID_STORAGE_KEY);

    if (!id) {
      id = random();
      localStorage.setItem(INSTANCE_ID_STORAGE_KEY, id);
    }

    return id;
  } catch {
    return random();
  }
}

export interface AbbacchioClientOptions {
  /** Base URL of the OTLP server (e.g. "http://localhost:4000"). Logs go to {endpoint}/v1/logs */
  endpoint?: string;
  /** @deprecated Use `endpoint` instead */
  url?: string;
  /** Service name — maps to OTLP resource attribute `service.name`. Defaults to 'default' */
  serviceName?: string;
  /**
   * Self-declared emitter label sent on every request via the `X-Source` header.
   * Not cryptographically verified.
   */
  source?: string;
  /**
   * Self-declared unique instance id sent via the `X-Instance-Id` header.
   * Defaults to a random id persisted in localStorage (stable across reloads).
   */
  instanceId?: string;
  /** Additional OTLP resource attributes */
  resourceAttributes?: Record<string, string>;
  /** Number of log records to batch before sending. Defaults to 1000 */
  batchSize?: number;
  /** Interval in ms between flushes. Defaults to 2000 */
  flushInterval?: number;
  /** Additional headers to send with requests */
  headers?: Record<string, string>;
  /** Whether to send logs to the server. Defaults to true */
  enabled?: boolean;
  /**
   * Max records held per buffer (logs/metrics/spans) before excess is dropped
   * instead of buffered. Bounds memory under a runaway producer. Defaults to 10000.
   */
  maxBufferSize?: number;
  /**
   * Max data points accepted per second across all signals (intake throttle).
   * Excess is dropped locally with a throttled warning. Set to 0 to disable.
   * Defaults to 2000.
   */
  maxPointsPerSecond?: number;
}

/** Error details on a log entry; extra fields are sent as-is. */
export interface LogEntryError extends Attributes {
  name?: string;
  message?: string;
  stack?: string;
}

/** A log record; fields beyond the named ones are sent as attributes. */
export interface LogEntry extends Attributes {
  level: number;
  time: number;
  msg: string;
  name?: string;
  error?: LogEntryError;
  network?: {
    method?: string;
    url?: string;
    type?: 'fetch' | 'xhr' | 'websocket';
    status?: number;
    duration?: number;
    requestBody?: unknown;
    requestHeaders?: unknown;
    payload?: unknown;
    event?: 'connect' | 'disconnect' | 'error' | 'message_in' | 'message_out';
  };
  caller?: {
    function?: string;
    file?: string;
    line?: number;
    column?: number;
  };
}

/**
 * Browser HTTP client for Abbacchio (OTLP native).
 * Sends logs via POST /v1/logs in ExportLogsServiceRequest format.
 */
export class AbbacchioClient {
  private static SCOPE = '@abbacchio/browser-transport';
  private static KEEPALIVE_MAX_BYTES = 60_000;

  private endpoint: string;
  private serviceName: string;
  private source?: string;
  private instanceId?: string;
  private resourceAttributes: Record<string, string>;
  private batchSize: number;
  private flushInterval: number;
  private headers: Record<string, string>;
  private enabled: boolean;
  private flow: FlowControl;

  private logs: SignalBuffer<LogEntry>;
  private metrics: SignalBuffer<MetricRecord>;
  private spans: SignalBuffer<SpanRecord>;
  private isClosed = false;
  // Set once the page starts unloading: sends switch to keepalive and ignore 429 pauses.
  private unloading = false;
  private readonly onUnload = (): void => {
    this.unloading = true;
    void this.flushAll(true);
  };

  constructor(options: AbbacchioClientOptions = {}) {
    this.endpoint = resolveEndpoint(options);
    this.serviceName = options.serviceName || 'default';
    this.source = options.source;
    this.instanceId = options.instanceId ?? defaultBrowserInstanceId();
    this.resourceAttributes = options.resourceAttributes || {};
    this.batchSize = options.batchSize || 1000;
    this.flushInterval = options.flushInterval || 2000;
    this.headers = options.headers || {};
    this.enabled = options.enabled ?? true;

    this.flow = new FlowControl({
      maxBufferSize: options.maxBufferSize ?? 10000,
      maxPointsPerSecond: options.maxPointsPerSecond ?? 2000,
    });

    // A full log batch or the log timer flushes every signal, not just logs.
    this.logs = this.buffer(
      (batch) => this.post('/v1/logs', () => buildLogsPayload(batch, this.payloadContext())),
      () => void this.flush(),
    );
    this.metrics = this.buffer((batch) =>
      this.post('/v1/metrics', () => buildMetricsPayload(batch, this.payloadContext())),
    );
    this.spans = this.buffer((batch) =>
      this.post('/v1/traces', () => buildSpansPayload(batch, this.payloadContext())),
    );

    // Flush on page unload
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', this.onUnload);
      window.addEventListener('pagehide', this.onUnload);
    }
  }

  private buffer<T>(
    send: (batch: T[]) => Promise<boolean>,
    onFlushDue?: () => void,
  ): SignalBuffer<T> {
    return new SignalBuffer<T>({
      flow: this.flow,
      batchSize: () => this.batchSize,
      send,
      armTimer: (fn) => setTimeout(fn, this.flushInterval),
      isClosed: () => this.isClosed,
      onFlushDue,
    });
  }

  /** Base URL telemetry is sent to (network capture must ignore it to avoid self-capture). */
  getEndpoint(): string {
    return this.endpoint;
  }

  enable(): void {
    this.enabled = true;
  }
  disable(): void {
    this.enabled = false;
  }
  isEnabled(): boolean {
    return this.enabled;
  }

  /** Add a log to the buffer and trigger send if needed */
  add(log: LogEntry): void {
    if (this.enabled && !this.isClosed) this.logs.add(log);
  }

  /** Flush all buffers (logs, metrics, traces) */
  async flush(): Promise<void> {
    await this.flushAll(false);
  }

  /** `force` sends even while paused by a 429 (close/unload: no later retry). */
  private async flushAll(force: boolean): Promise<void> {
    await Promise.all([this.flushLogs(force), this.flushMetrics(force), this.flushSpans(force)]);
  }

  async flushLogs(force = false): Promise<void> {
    await this.logs.flush(force);
  }

  // ─── Metrics ───────────────────────────────────────

  /** Add a metric data point to the buffer */
  addMetric(metric: MetricRecord): void {
    // Stamped now: points sent together did not happen together.
    if (this.enabled && !this.isClosed) this.metrics.add({ time: Date.now(), ...metric });
  }

  async flushMetrics(force = false): Promise<void> {
    await this.metrics.flush(force);
  }

  // ─── Traces ────────────────────────────────────────

  /** Add a trace span to the buffer */
  addSpan(span: SpanRecord): void {
    if (this.enabled && !this.isClosed) this.spans.add(span);
  }

  async flushSpans(force = false): Promise<void> {
    await this.spans.flush(force);
  }

  // ─── Shared ────────────────────────────────────────

  async close(): Promise<void> {
    this.isClosed = true;

    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', this.onUnload);
      window.removeEventListener('pagehide', this.onUnload);
    }

    for (const buffer of [this.logs, this.metrics, this.spans]) buffer.cancelTimer();

    await this.flushAll(true);
  }

  private payloadContext(): PayloadContext {
    return {
      resource: buildResourceAttributes(this.serviceName, this.resourceAttributes),
      scope: AbbacchioClient.SCOPE,
      toAttributes: toOtlpAttributes,
    };
  }

  /** Delivery problems already reported (`unreachable`, `status 401`…). */
  private readonly deliveryWarnings = new Set<string>();

  /**
   * Say once per kind of problem why telemetry is not arriving. Exports fail
   * silently otherwise: a server that refuses the page's origin (CORS) or the
   * key drops every record with nothing but a network error in DevTools.
   */
  private warnDelivery(problem: string, path: string, detail = ''): void {
    if (this.deliveryWarnings.has(problem)) return;

    this.deliveryWarnings.add(problem);

    const origin = typeof location !== 'undefined' ? location.origin : 'this process';

    const cause =
      problem === 'unreachable'
        ? `cannot reach ${this.endpoint}${path} from ${origin} (${detail}). ` +
          `If the server is running, it may refuse this origin: allow it in the server's CORS_ORIGIN`
        : `${this.endpoint}${path} answered ${problem.replace('status ', '')} to ${origin}`;

    console.warn(`[abbacchio] telemetry is not being delivered: ${cause}.`);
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
      // keepalive lets the request outlive the page, but browsers reject
      // keepalive bodies over ~64KB, so larger final batches use a plain fetch.
      keepalive: (body) =>
        this.unloading &&
        new TextEncoder().encode(body).length < AbbacchioClient.KEEPALIVE_MAX_BYTES,
      onDeliveryProblem: (problem) =>
        problem.kind === 'unreachable'
          ? this.warnDelivery('unreachable', path, problem.message)
          : this.warnDelivery(`status ${problem.status}`, path),
    });
  }

  /** Update client configuration */
  configure(options: Partial<AbbacchioClientOptions>): void {
    if (options.endpoint !== undefined) this.endpoint = options.endpoint;

    if (options.url !== undefined && !options.endpoint)
      this.endpoint = endpointFromUrl(options.url);

    if (options.serviceName !== undefined) this.serviceName = options.serviceName;

    if (options.source !== undefined) this.source = options.source;

    if (options.instanceId !== undefined) this.instanceId = options.instanceId;

    if (options.resourceAttributes !== undefined)
      this.resourceAttributes = options.resourceAttributes;

    if (options.enabled !== undefined) this.enabled = options.enabled;

    if (options.batchSize !== undefined) this.batchSize = options.batchSize;

    if (options.flushInterval !== undefined) this.flushInterval = options.flushInterval;

    if (options.headers !== undefined) this.headers = options.headers;

    this.flow.setLimits({
      maxBufferSize: options.maxBufferSize,
      maxPointsPerSecond: options.maxPointsPerSecond,
    });
  }
}

/**
 * Create a new Abbacchio OTLP client instance
 */
export function createClient(options?: AbbacchioClientOptions): AbbacchioClient {
  return new AbbacchioClient(options);
}
