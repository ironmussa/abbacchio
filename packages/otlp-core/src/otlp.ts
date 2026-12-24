import { isNumber, isString } from './guards.js';
import { isTraceId, type TraceContext } from './trace-context.js';

/** Default Abbacchio API base URL when the caller configures none. */
export const DEFAULT_ENDPOINT = 'http://localhost:4000';

export interface OtlpAnyValue {
  stringValue?: string;
  intValue?: number;
  doubleValue?: number;
  boolValue?: boolean;
}

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

/**
 * Telemetry attributes as the host app hands them over. Values are arbitrary
 * by design: each transport's AttributeEncoder is the boundary that parses them
 * into OTLP values, and a narrower type would reject callers' own types.
 */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- see above
export type Attributes = Record<string, unknown>;

/**
 * Turns a flat record into OTLP attributes. Each transport supplies its own,
 * because Node and the browser encode nested values and nulls differently.
 */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- encoders take Attributes, see above
export type AttributeEncoder = (obj: Attributes) => OtlpKeyValue[];

/** Everything a payload builder needs besides the records themselves. */
export interface PayloadContext {
  /** Resource attributes, e.g. from buildResourceAttributes. */
  resource: OtlpKeyValue[];
  /** Instrumentation scope name, i.e. the sending package. */
  scope: string;
  toAttributes: AttributeEncoder;
}

export interface OtlpLogRecord {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: OtlpAnyValue;
  attributes: OtlpKeyValue[];
  traceId?: string;
  spanId?: string;
}

export interface OtlpNumberDataPoint {
  timeUnixNano: string;
  asDouble: number;
  attributes: OtlpKeyValue[];
}

export interface OtlpHistogramDataPoint {
  timeUnixNano: string;
  count: number;
  sum: number;
  min: number;
  max: number;
  bucketCounts: string[];
  explicitBounds: number[];
  attributes: OtlpKeyValue[];
}

export interface OtlpMetric {
  name: string;
  description: string;
  unit: string;
  sum?: { dataPoints: OtlpNumberDataPoint[]; aggregationTemporality: number; isMonotonic: boolean };
  gauge?: { dataPoints: OtlpNumberDataPoint[] };
  histogram?: { dataPoints: OtlpHistogramDataPoint[]; aggregationTemporality: number };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status?: { code: number; message?: string };
}

interface OtlpResource {
  attributes: OtlpKeyValue[];
}

/** ExportLogsServiceRequest */
export interface OtlpLogsPayload {
  resourceLogs: {
    resource: OtlpResource;
    scopeLogs: { scope: { name: string }; logRecords: OtlpLogRecord[] }[];
  }[];
}

/** ExportMetricsServiceRequest */
export interface OtlpMetricsPayload {
  resourceMetrics: {
    resource: OtlpResource;
    scopeMetrics: { scope: { name: string }; metrics: OtlpMetric[] }[];
  }[];
}

/** ExportTraceServiceRequest */
export interface OtlpTracesPayload {
  resourceSpans: {
    resource: OtlpResource;
    scopeSpans: { scope: { name: string }; spans: OtlpSpan[] }[];
  }[];
}

/** Any OTLP/HTTP JSON export request. */
export type OtlpPayload = OtlpLogsPayload | OtlpMetricsPayload | OtlpTracesPayload;

/**
 * A metric data point to send via OTLP.
 */
export interface MetricRecord {
  name: string;
  description?: string;
  unit?: string;
  type: 'sum' | 'gauge';
  value: number;
  /** When it was measured, epoch ms. The clients set it when the metric is added. */
  time?: number;
  attributes?: Attributes;
  isMonotonic?: boolean;
}

/**
 * A trace span to send via OTLP.
 */
export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: Attributes;
  status?: { code: number; message?: string };
}

/**
 * OTLP severity numbers per OpenTelemetry spec.
 * https://opentelemetry.io/docs/specs/otel/logs/data-model/#severity-fields
 */
interface OtlpSeverity {
  number: number;
  text: string;
}

const INFO_SEVERITY: OtlpSeverity = { number: 9, text: 'INFO' };

const PINO_TO_OTLP_SEVERITY = new Map<number, OtlpSeverity>([
  [10, { number: 1, text: 'TRACE' }],
  [20, { number: 5, text: 'DEBUG' }],
  [30, INFO_SEVERITY],
  [40, { number: 13, text: 'WARN' }],
  [50, { number: 17, text: 'ERROR' }],
  [60, { number: 21, text: 'FATAL' }],
]);

/**
 * Resolve the base URL from the `endpoint` option or the deprecated full `url`
 * option, whose path is stripped.
 */
export function resolveEndpoint(options: { endpoint?: string; url?: string }): string {
  if (options.url && !options.endpoint) return endpointFromUrl(options.url);

  return options.endpoint || DEFAULT_ENDPOINT;
}

/** Strip the path from a full ingestion URL, keeping protocol and host. */
export function endpointFromUrl(url: string): string {
  try {
    const u = new URL(url);

    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
}

export function buildResourceAttributes(
  serviceName: string,
  resourceAttributes: Record<string, string>,
): OtlpKeyValue[] {
  const attrs: OtlpKeyValue[] = [{ key: 'service.name', value: { stringValue: serviceName } }];

  for (const [key, val] of Object.entries(resourceAttributes)) {
    attrs.push({ key, value: { stringValue: val } });
  }

  return attrs;
}

/**
 * Moves a log's `traceId` and `spanId` out of its attributes into the fields
 * OTLP has for them. A value that is not a trace id stays an attribute.
 */
function splitTrace(log: Attributes): { trace: Partial<TraceContext>; extra: Attributes } {
  const { traceId, spanId, ...extra } = log;

  if (!isString(traceId) || !isTraceId(traceId)) return { trace: {}, extra: log };

  return { trace: isString(spanId) ? { traceId, spanId } : { traceId }, extra };
}

/** Build an ExportLogsServiceRequest from pino-shaped log records. */
export function buildLogsPayload(
  logs: Attributes[],
  { resource, scope, toAttributes }: PayloadContext,
): OtlpLogsPayload {
  const logRecords = logs.map((log): OtlpLogRecord => {
    const { level, msg, message, time, ...rest } = log;
    const { trace, extra } = splitTrace(rest);
    const severity = (isNumber(level) && PINO_TO_OTLP_SEVERITY.get(level)) || INFO_SEVERITY;
    const body = msg || message || '';
    const timeNano = String((isNumber(time) && time ? time : Date.now()) * 1_000_000);

    return {
      timeUnixNano: timeNano,
      observedTimeUnixNano: timeNano,
      severityNumber: severity.number,
      severityText: severity.text,
      body: { stringValue: String(body) },
      attributes: toAttributes(extra),
      ...trace,
    };
  });

  return {
    resourceLogs: [
      {
        resource: { attributes: resource },
        scopeLogs: [{ scope: { name: scope }, logRecords }],
      },
    ],
  };
}

/** Wrap already-encoded OTLP metrics in an ExportMetricsServiceRequest. */
export function wrapMetrics(
  metrics: OtlpMetric[],
  { resource, scope }: Pick<PayloadContext, 'resource' | 'scope'>,
): OtlpMetricsPayload {
  return {
    resourceMetrics: [
      {
        resource: { attributes: resource },
        scopeMetrics: [{ scope: { name: scope }, metrics }],
      },
    ],
  };
}

/** Build an ExportMetricsServiceRequest, one OTLP metric per metric name. */
export function buildMetricsPayload(
  metrics: MetricRecord[],
  context: PayloadContext,
): OtlpMetricsPayload {
  const { toAttributes } = context;
  const byName = new Map<string, MetricRecord[]>();

  for (const m of metrics) {
    const arr = byName.get(m.name) || [];
    arr.push(m);
    byName.set(m.name, arr);
  }

  const otlpMetrics: OtlpMetric[] = [];

  for (const [name, records] of byName) {
    const first = records[0];

    const dataPoints = records.map((r): OtlpNumberDataPoint => ({
      timeUnixNano: String((r.time ?? Date.now()) * 1_000_000),
      asDouble: r.value,
      attributes: r.attributes ? toAttributes(r.attributes) : [],
    }));

    const metric: OtlpMetric = {
      name,
      description: first.description || '',
      unit: first.unit || '',
    };

    if (first.type === 'sum') {
      metric.sum = {
        dataPoints,
        aggregationTemporality: 2, // CUMULATIVE
        isMonotonic: first.isMonotonic ?? true,
      };
    } else {
      metric.gauge = { dataPoints };
    }

    otlpMetrics.push(metric);
  }

  return wrapMetrics(otlpMetrics, context);
}

/** Build an ExportTraceServiceRequest. */
export function buildSpansPayload(
  spans: SpanRecord[],
  { resource, scope, toAttributes }: PayloadContext,
): OtlpTracesPayload {
  const otlpSpans = spans.map((s): OtlpSpan => ({
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    name: s.name,
    kind: s.kind ?? 1, // SPAN_KIND_INTERNAL
    startTimeUnixNano: s.startTimeUnixNano,
    endTimeUnixNano: s.endTimeUnixNano,
    attributes: s.attributes ? toAttributes(s.attributes) : [],
    status: s.status,
  }));

  return {
    resourceSpans: [
      {
        resource: { attributes: resource },
        scopeSpans: [{ scope: { name: scope }, spans: otlpSpans }],
      },
    ],
  };
}
