export {
  DEFAULT_ENDPOINT,
  buildLogsPayload,
  buildMetricsPayload,
  buildResourceAttributes,
  buildSpansPayload,
  endpointFromUrl,
  resolveEndpoint,
  wrapMetrics,
} from './otlp.js';

export type {
  AttributeEncoder,
  Attributes,
  MetricRecord,
  OtlpAnyValue,
  OtlpHistogramDataPoint,
  OtlpKeyValue,
  OtlpLogRecord,
  OtlpLogsPayload,
  OtlpMetric,
  OtlpMetricsPayload,
  OtlpPayload,
  OtlpNumberDataPoint,
  OtlpSpan,
  OtlpTracesPayload,
  PayloadContext,
  SpanRecord,
} from './otlp.js';

export {
  isTraceId,
  newSpanId,
  newTraceId,
  parseTraceparent,
  toTraceparent,
} from './trace-context.js';

export type { TraceContext } from './trace-context.js';

export { isBoolean, isNumber, isString } from './guards.js';

export { CONSOLE_LEVELS, CONSOLE_METHODS, bindConsole } from './console.js';

export type { ConsoleFn, ConsoleMethod } from './console.js';

export { FlowControl } from './flow-control.js';

export type { FlowControlOptions } from './flow-control.js';

export { SignalBuffer } from './signal-buffer.js';

export type { SignalBufferOptions } from './signal-buffer.js';

export { postOtlp } from './http.js';

export type { DeliveryProblem, PostOtlpOptions } from './http.js';
