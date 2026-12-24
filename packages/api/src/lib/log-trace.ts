import type { IncomingLog, JsonValue } from '../types.js';
import { isString } from './guards.js';

type LogTrace = Pick<IncomingLog, 'traceId' | 'spanId'>;

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(?:-|$)/i;

const text = (value: JsonValue | undefined) => (isString(value) && value ? value : undefined);

/**
 * The operation a log belongs to. Loggers name it in different ways: OTLP and
 * our transports have fields for it, OpenTelemetry's logger instrumentations
 * add `trace_id`, and an app may log the `traceparent` of a request.
 */
export function traceOf(log: IncomingLog): LogTrace {
  const traceId = text(log.traceId) ?? text(log.trace_id);

  if (traceId) return { traceId, spanId: text(log.spanId) ?? text(log.span_id) };

  const match = TRACEPARENT.exec(text(log.traceparent) ?? '');

  return match && !/^0+$/.test(match[1])
    ? { traceId: match[1].toLowerCase(), spanId: match[2].toLowerCase() }
    : {};
}
