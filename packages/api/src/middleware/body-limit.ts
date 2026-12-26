import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

/** Counts the bytes as they arrive, so it also stops a chunked body that hides its size. */
export function limitBody(maxSize: number): MiddlewareHandler {
  return bodyLimit({ maxSize, onError: (c) => c.json({ error: 'Payload Too Large' }, 413) });
}
