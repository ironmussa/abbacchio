import { AsyncLocalStorage } from 'node:async_hooks';

import { toTraceparent, type TraceContext } from '@abbacchio/otlp-core';

/** Work started just before an operation ended still belongs to it for this long. */
const LINGER_MS = 30_000;

interface Scope {
  context: TraceContext;
  /** When the operation ended, or null while it runs. */
  endedAt: number | null;
}

const scopes = new AsyncLocalStorage<Scope>();

/**
 * Runs `work` as part of an operation: logs written inside it, also after an
 * `await`, carry its trace. Prefer `withSpan`, which also records the span.
 *
 * A timer or a connection created inside `work` outlives it, and would carry
 * its trace for ever: the scope closes shortly after `work` ends.
 */
export async function runWithTrace<T>(
  { traceId, spanId }: TraceContext,
  work: () => Promise<T> | T,
): Promise<T> {
  const scope: Scope = { context: { traceId, spanId }, endedAt: null };

  try {
    return await scopes.run(scope, work);
  } finally {
    scope.endedAt = Date.now();
  }
}

/** The operation the current code runs in, or undefined outside of one. */
export function activeTrace(): TraceContext | undefined {
  const scope = scopes.getStore();

  if (!scope || (scope.endedAt !== null && Date.now() - scope.endedAt > LINGER_MS)) {
    return undefined;
  }

  return scope.context;
}

/** Headers for a call to another process, so its spans join this trace. */
export function traceHeaders(): Record<string, string> {
  const context = activeTrace();

  return context ? { traceparent: toTraceparent(context) } : {};
}

/**
 * Pino's `mixin` option for loggers that write through a worker thread, where
 * the operation is no longer known: `pino({ mixin: traceMixin }, transport)`.
 */
export function traceMixin(): Partial<TraceContext> {
  return { ...activeTrace() };
}
