/** The operation a record belongs to, as W3C Trace Context names it. */
export interface TraceContext {
  /** 32 lowercase hex digits. */
  traceId: string;
  /** 16 lowercase hex digits. */
  spanId: string;
}

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(?:-|$)/;

function randomHex(bytes: number): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));

  return Array.from(values, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const newTraceId = (): string => randomHex(16);

export const newSpanId = (): string => randomHex(8);

/** True for an id of the right length that is not all zeros, which means "none". */
export function isTraceId(id: string): boolean {
  return /^[0-9a-f]{32}$/i.test(id) && !/^0+$/.test(id);
}

/** The value of the `traceparent` header for calls made inside `context`. */
export function toTraceparent({ traceId, spanId }: TraceContext): string {
  return `00-${traceId}-${spanId}-01`;
}

/** Reads a `traceparent` header; null when it is missing or malformed. */
export function parseTraceparent(header: string | null | undefined): TraceContext | null {
  const match = TRACEPARENT.exec(header ?? '');

  if (!match || !isTraceId(match[1])) return null;

  return { traceId: match[1], spanId: match[2] };
}
