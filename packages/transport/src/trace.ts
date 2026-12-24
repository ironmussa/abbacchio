import {
  isString,
  newSpanId,
  newTraceId,
  parseTraceparent,
  type Attributes,
  type TraceContext,
} from '@abbacchio/otlp-core';

import type { AbbacchioClient } from './client.js';
import { activeTrace, runWithTrace } from './trace-context.js';

/** Heap in use, or 0 on a runtime without process.memoryUsage. */
export function getMemoryUsageBytes(): number {
  if (typeof process === 'undefined') return 0;

  return process.memoryUsage?.().heapUsed ?? 0;
}

export interface TraceOptions {
  name: string;
  /** Defaults to the trace of the operation this one runs in. */
  traceId?: string;
  parentSpanId?: string;
  attributes?: Attributes;
}

export interface SpanOptions {
  name: string;
  attributes?: Attributes;
  /**
   * OTLP span kind: 1 internal (default), 2 server, 3 client, 4 producer,
   * 5 consumer.
   */
  kind?: number;
  /** The `traceparent` header of the request being served: this span continues its trace. */
  traceparent?: string | null;
}

/** The running span, for what is only known while it runs. */
export interface ActiveSpan extends TraceContext {
  /** Recorded when the span ends, so it may still change (a route known after matching). */
  name: string;
  attributes: Attributes;
  /** Marks the span as failed without throwing, e.g. for an HTTP 500 answer. */
  fail(message: string): void;
}

interface StartedSpan {
  span: ActiveSpan;
  end(extra?: Attributes): void;
}

function startSpan(
  client: AbbacchioClient,
  options: { name: string; kind?: number; attributes?: Attributes },
  parent: { traceId: string; spanId?: string } | null | undefined,
): StartedSpan {
  // Wall clock for the span's position in time; monotonic clock for its
  // duration, so sub-millisecond operations are measured precisely.
  const startNano = BigInt(Date.now()) * 1_000_000n;
  const startMono = monotonicNanos();
  let failure: string | null = null;

  const span: ActiveSpan = {
    traceId: parent?.traceId ?? newTraceId(),
    spanId: newSpanId(),
    name: options.name,
    attributes: { ...options.attributes },
    fail: (message) => {
      failure = message;
    },
  };

  return {
    span,
    end: (extra) => {
      const durationNano = monotonicNanos() - startMono;

      client.addSpan({
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: parent?.spanId,
        name: span.name,
        kind: options.kind ?? 1,
        startTimeUnixNano: startNano.toString(),
        endTimeUnixNano: (startNano + durationNano).toString(),
        attributes: {
          ...span.attributes,
          'duration.ms': Number(durationNano) / 1_000_000,
          ...extra,
        },
        status: failure === null ? { code: 1 } : { code: 2, message: failure },
      });
    },
  };
}

async function runSpan<T>(
  { span, end }: StartedSpan,
  work: (span: ActiveSpan) => Promise<T> | T,
  extra?: () => Attributes,
): Promise<T> {
  try {
    return await runWithTrace(span, () => work(span));
  } catch (error) {
    span.fail(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    end(extra?.());
  }
}

/**
 * Runs an operation and records it as a span. What happens inside, also after
 * an `await`, is linked to it: logs carry its trace, spans become its children,
 * and `traceHeaders()` passes it on to other processes. If `work` throws, the
 * span is marked as failed and the error goes on.
 *
 * @example
 * ```typescript
 * await withSpan(telemetry, { name: 'orders.save', kind: 2, traceparent }, async (span) => {
 *   log.info('saving');                                     // carries the trace
 *   await fetch(stockUrl, { headers: { ...traceHeaders() } }); // continues it there
 *   span.attributes['order.items'] = items.length;
 * });
 * ```
 */
export function withSpan<T>(
  client: AbbacchioClient,
  options: string | SpanOptions,
  work: (span: ActiveSpan) => Promise<T> | T,
): Promise<T> {
  const opts: SpanOptions = isString(options) ? { name: options } : options;

  return runSpan(
    startSpan(client, opts, parseTraceparent(opts.traceparent) ?? activeTrace()),
    work,
  );
}

/** Monotonic nanoseconds: process.hrtime in Node/Bun, performance.now() elsewhere. */
function monotonicNanos(): bigint {
  if (typeof process !== 'undefined' && process.hrtime?.bigint) {
    return process.hrtime.bigint();
  }

  return BigInt(Math.round(performance.now() * 1_000_000));
}

/**
 * Executes an operation, capturing execution time and memory delta.
 * Records the operation as an OTLP Span via the provided AbbacchioClient.
 */
export async function traceWithMemory<T>(
  client: AbbacchioClient,
  options: string | TraceOptions,
  operation: () => Promise<T> | T,
): Promise<T> {
  const opts: TraceOptions = isString(options) ? { name: options } : options;
  const active = activeTrace();

  const parent = opts.traceId
    ? { traceId: opts.traceId, spanId: opts.parentSpanId }
    : active && { traceId: active.traceId, spanId: opts.parentSpanId ?? active.spanId };

  const startMemory = getMemoryUsageBytes();

  return runSpan(startSpan(client, opts, parent), operation, () => {
    const endMemory = getMemoryUsageBytes();
    const memoryDelta = endMemory - startMemory;

    return {
      'memory.start_bytes': startMemory,
      'memory.end_bytes': endMemory,
      'memory.delta_bytes': memoryDelta,
      'memory.is_leak_suspect': memoryDelta > 50_000_000, // True if > 50MB
    };
  });
}
