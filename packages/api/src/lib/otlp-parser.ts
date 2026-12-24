import type { Attributes, IncomingLog, MetricDataPoint, TraceSpan } from '../types.js';

// --- OTLP JSON Types ---
// Simplified types based on OTLP HTTP JSON specs
// https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding

export interface OTLPResource {
  attributes?: OTLPKeyValue[];
}

export interface OTLPKeyValue {
  key: string;
  value: {
    stringValue?: string;
    intValue?: number | string;
    doubleValue?: number;
    boolValue?: boolean;
  };
}

export interface OTLPExportLogsServiceRequest {
  resourceLogs?: {
    resource?: OTLPResource;
    scopeLogs?: {
      logRecords?: any[];
    }[];
  }[];
}

export interface OTLPExportMetricsServiceRequest {
  resourceMetrics?: {
    resource?: OTLPResource;
    scopeMetrics?: {
      metrics?: any[];
    }[];
  }[];
}

export interface OTLPExportTraceServiceRequest {
  resourceSpans?: {
    resource?: OTLPResource;
    scopeSpans?: {
      spans?: any[];
    }[];
  }[];
}

/**
 * Extract channel from OTLP Resource attributes (service.name)
 * Fallbacks to a default if not found.
 */
function getChannelFromResource(
  resource: OTLPResource | undefined,
  defaultChannel: string,
): string {
  if (!resource || !Array.isArray(resource.attributes)) {
    return defaultChannel;
  }

  const serviceNameAttr = resource.attributes.find((attr) => attr.key === 'service.name');

  if (serviceNameAttr && serviceNameAttr.value && serviceNameAttr.value.stringValue) {
    return serviceNameAttr.value.stringValue;
  }

  return defaultChannel;
}

const INSTANCE_KEY = 'service.instance.id';

/** Emitter identity carried by OTLP Resource attributes. */
interface ResourceIdentity {
  source?: string;
  instanceId?: string;
}

/**
 * Extract emitter identity from OTLP Resource attributes.
 * Uses the standard `service.instance.id` resource attribute for instanceId.
 * These are fallbacks; request headers (X-Source/X-Instance-Id) take precedence
 * and are applied later by the handler via stampIdentity().
 */
function getIdentityFromResource(resource: OTLPResource | undefined): ResourceIdentity {
  if (!resource || !Array.isArray(resource.attributes)) return {};
  let source: string | undefined;
  let instanceId: string | undefined;

  for (const attr of resource.attributes) {
    const val = attr.value?.stringValue;

    if (!val) continue;

    if (attr.key === INSTANCE_KEY) instanceId = val;
    else if (attr.key === 'service.source') source = val;
  }

  return { source, instanceId };
}

/**
 * Resource attributes copied onto every log, metric data point and span.
 * They identify *which build* emitted the telemetry, so runs of different
 * versions can be filtered and compared (see lib/compare.ts). Everything else
 * on the resource (host.*, process.*, telemetry.sdk.*) is dropped to keep rows
 * small. Point-level attributes with the same key take precedence.
 */
export const RESOURCE_ATTRIBUTE_ALLOWLIST = [
  'service.version',
  'service.namespace',
  'deployment.environment',
  'deployment.environment.name',
  'vcs.ref.head.name',
  'vcs.ref.head.revision',
] as const;

const RESOURCE_ATTRIBUTE_KEYS = new Set<string>(RESOURCE_ATTRIBUTE_ALLOWLIST);

type AttributeMap = Record<string, string | number | boolean>;

/** Allow-listed resource attributes, or null when there are none (the common case). */
function getResourceAttributes(resource: OTLPResource | undefined): AttributeMap | null {
  if (!resource || !Array.isArray(resource.attributes)) return null;

  const picked = resource.attributes.filter((attr) => RESOURCE_ATTRIBUTE_KEYS.has(attr.key));

  return picked.length > 0 ? parseAttributes(picked) : null;
}

/**
 * Add resource attributes to a record's own (freshly parsed) attributes, in
 * place: this runs once per log record, data point and span, so it must not
 * allocate a copy. Keys already on the record win.
 */
function withResourceAttributes(
  attributes: AttributeMap,
  resourceAttributes: AttributeMap | null,
): AttributeMap {
  if (resourceAttributes === null) return attributes;

  for (const key in resourceAttributes) {
    if (!(key in attributes)) attributes[key] = resourceAttributes[key];
  }

  return attributes;
}

/**
 * Convert OTLP KeyValue array to a simple Record map
 */
function parseAttributes(attributes?: OTLPKeyValue[]): Attributes {
  const result: Attributes = {};

  if (!Array.isArray(attributes)) return result;

  for (const attr of attributes) {
    const val = attr.value;

    if (!val) continue;

    if (val.stringValue !== undefined) result[attr.key] = val.stringValue;
    else if (val.intValue !== undefined) result[attr.key] = Number(val.intValue);
    else if (val.doubleValue !== undefined) result[attr.key] = val.doubleValue;
    else if (val.boolValue !== undefined) result[attr.key] = val.boolValue;
  }

  return result;
}

/**
 * Walk resource → scope → records, yielding each scope's records with the
 * resource they belong to. Skips any level that is missing or not an array.
 */
function* recordsByResource<R extends { resource?: OTLPResource }, S, T>(
  resources: R[] | undefined,
  scopesOf: (resource: R) => S[] | undefined,
  recordsOf: (scope: S) => T[] | undefined,
): Generator<[OTLPResource | undefined, T[]]> {
  if (!Array.isArray(resources)) return;

  for (const resource of resources) {
    const scopes = scopesOf(resource);

    if (!Array.isArray(scopes)) continue;

    for (const scope of scopes) {
      const records = recordsOf(scope);

      if (Array.isArray(records)) yield [resource.resource, records];
    }
  }
}

/**
 * Maps OTLP severity number to Pino level number
 */
function severityNumberToPinoLevel(severityNumber?: number): number {
  if (!severityNumber) return 30; // Default info

  // OTel SeverityNumber:
  // 1-4: TRACE -> Pino 10
  // 5-8: DEBUG -> Pino 20
  // 9-12: INFO -> Pino 30
  // 13-16: WARN -> Pino 40
  // 17-20: ERROR -> Pino 50
  // 21-24: FATAL -> Pino 60
  if (severityNumber <= 4) return 10;

  if (severityNumber <= 8) return 20;

  if (severityNumber <= 12) return 30;

  if (severityNumber <= 16) return 40;

  if (severityNumber <= 20) return 50;

  return 60;
}

/**
 * Parse OTLP JSON logs request into Abbacchio IncomingLog[]
 */
export function parseOtlpLogs(
  request: OTLPExportLogsServiceRequest,
  defaultChannel: string,
): IncomingLog[] {
  const incomingLogs: IncomingLog[] = [];

  const scopes = recordsByResource(
    request.resourceLogs,
    (resourceLog) => resourceLog.scopeLogs,
    (scopeLog) => scopeLog.logRecords,
  );

  for (const [resource, logRecords] of scopes) {
    const channel = getChannelFromResource(resource, defaultChannel);
    const identity = getIdentityFromResource(resource);
    const resourceAttributes = getResourceAttributes(resource);

    for (const logRecord of logRecords) {
      const timeUnixNano = logRecord.timeUnixNano || logRecord.observedTimeUnixNano;
      const time = timeUnixNano ? Math.floor(Number(timeUnixNano) / 1_000_000) : Date.now();

      const attributes = withResourceAttributes(
        parseAttributes(logRecord.attributes),
        resourceAttributes,
      );

      const msg = logRecord.body?.stringValue || '';

      const incoming: IncomingLog = {
        time,
        level: severityNumberToPinoLevel(logRecord.severityNumber),
        msg,
        channel: channel,
        traceId: logRecord.traceId,
        spanId: logRecord.spanId,
        source: identity.source,
        instanceId: identity.instanceId,
        ...attributes, // Dump attributes at root
      };

      incomingLogs.push(incoming);
    }
  }

  return incomingLogs;
}

/** The data points of a sum, gauge or histogram, or none if absent. */
function dataPointsOf(series: { dataPoints?: unknown } | undefined): any[] {
  return Array.isArray(series?.dataPoints) ? series.dataPoints : [];
}

/** Value of a sum or gauge data point, which carries either asDouble or asInt. */
function numberValue(dp: any): number {
  return dp.asDouble !== undefined ? dp.asDouble : Number(dp.asInt || 0);
}

/** `process.memory.usage`, `nodejs.heap_used`, `runner.memory.rss_bytes`. */
const MEMORY_NAME = /(?:^|[._])(?:memory|heap|rss)(?:$|[._])/i;

/**
 * Memory keeps the process that sent it: two processes in one series look like
 * a leak, or hide one. The other metrics do not, to keep their rows small.
 * Only the resource attribute counts: the `X-Instance-Id` header of a browser
 * is the same in all its tabs.
 */
function withInstance(
  metric: { name?: string; unit?: string },
  resource: OTLPResource | undefined,
  resourceAttributes: AttributeMap | null,
): AttributeMap | null {
  if (metric.unit !== 'By' || !MEMORY_NAME.test(metric.name ?? '')) return resourceAttributes;
  const { instanceId } = getIdentityFromResource(resource);

  return instanceId ? { ...resourceAttributes, [INSTANCE_KEY]: instanceId } : resourceAttributes;
}

/**
 * Flatten one OTLP metric into data points, one per sum, gauge or
 * histogram point.
 */
function metricDataPoints(
  metric: any,
  channel: string,
  resourceAttributes: AttributeMap | null,
): MetricDataPoint[] {
  const { name, description, unit } = metric;
  const dataPoints: MetricDataPoint[] = [];

  // Sum (Counter) and Gauge
  for (const [type, series] of [
    ['Sum', metric.sum],
    ['Gauge', metric.gauge],
  ] as const) {
    for (const dp of dataPointsOf(series)) {
      dataPoints.push({
        name,
        description,
        unit,
        type,
        channel,
        timeUnixNano: Number(dp.timeUnixNano),
        value: numberValue(dp),
        attributes: withResourceAttributes(parseAttributes(dp.attributes), resourceAttributes),
      });
    }
  }

  // Histogram
  for (const dp of dataPointsOf(metric.histogram)) {
    dataPoints.push({
      name,
      description,
      unit,
      type: 'Histogram',
      channel,
      timeUnixNano: Number(dp.timeUnixNano),
      value: dp.sum !== undefined ? dp.sum : 0,
      count: dp.count !== undefined ? Number(dp.count) : 0,
      bucketCounts: Array.isArray(dp.bucketCounts) ? dp.bucketCounts.map(Number) : undefined,
      explicitBounds: Array.isArray(dp.explicitBounds) ? dp.explicitBounds.map(Number) : undefined,
      attributes: withResourceAttributes(parseAttributes(dp.attributes), resourceAttributes),
    });
  }

  return dataPoints;
}

/**
 * Parse OTLP JSON metrics request into Abbacchio MetricDataPoint[]
 */
export function parseOtlpMetrics(
  request: OTLPExportMetricsServiceRequest,
  defaultChannel: string,
): MetricDataPoint[] {
  const dataPoints: MetricDataPoint[] = [];

  const scopes = recordsByResource(
    request.resourceMetrics,
    (resourceMetric) => resourceMetric.scopeMetrics,
    (scopeMetric) => scopeMetric.metrics,
  );

  for (const [resource, metrics] of scopes) {
    const channel = getChannelFromResource(resource, defaultChannel);
    const resourceAttributes = getResourceAttributes(resource);

    for (const metric of metrics) {
      dataPoints.push(
        ...metricDataPoints(metric, channel, withInstance(metric, resource, resourceAttributes)),
      );
    }
  }

  return dataPoints;
}

/**
 * Parse OTLP JSON trace request into Abbacchio TraceSpan[]
 */
export function parseOtlpTraces(
  request: OTLPExportTraceServiceRequest,
  defaultChannel: string,
): TraceSpan[] {
  const spans: TraceSpan[] = [];

  const scopes = recordsByResource(
    request.resourceSpans,
    (resourceSpan) => resourceSpan.scopeSpans,
    (scopeSpan) => scopeSpan.spans,
  );

  for (const [resource, scopeSpans] of scopes) {
    const channel = getChannelFromResource(resource, defaultChannel);
    const resourceAttributes = getResourceAttributes(resource);

    for (const span of scopeSpans) {
      // OTLP nanosecond timestamps can be 19+ digits, exceeding JS Number.MAX_SAFE_INTEGER.
      // Convert to milliseconds using BigInt for precision.
      const startNano = BigInt(span.startTimeUnixNano || '0');
      const endNano = BigInt(span.endTimeUnixNano || '0');
      spans.push({
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        name: span.name,
        startTimeMs: Number(startNano / 1_000_000n),
        endTimeMs: Number(endNano / 1_000_000n),
        durationMs: endNano >= startNano ? Number(endNano - startNano) / 1_000_000 : 0,
        channel,
        attributes: withResourceAttributes(parseAttributes(span.attributes), resourceAttributes),
        status: span.status
          ? {
              code: span.status.code,
              message: span.status.message,
            }
          : undefined,
      });
    }
  }

  return spans;
}
