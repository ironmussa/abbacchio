import type { FlowControl } from './flow-control.js';
import type { OtlpPayload } from './otlp.js';

export interface PostOtlpOptions {
  endpoint: string;
  path: string;
  /** Builds the OTLP payload. Called inside the error guard, so encoding failures are swallowed too. */
  buildPayload: () => OtlpPayload;
  headers: Record<string, string>;
  /** Sent as `X-Source`. Self-declared, not verified. */
  source?: string;
  /** Sent as `X-Instance-Id`. Self-declared, not verified. */
  instanceId?: string;
  flow: FlowControl;
  /** Decide from the serialized body whether the request should use fetch keepalive. */
  keepalive?: (body: string) => boolean;
}

/**
 * POST an OTLP JSON payload. Returns true when the server rate-limited the
 * request (429). Encoding, serialization and network errors are swallowed so
 * bad telemetry or a server that is down never breaks the host app.
 */
export async function postOtlp(options: PostOtlpOptions): Promise<boolean> {
  try {
    const body = JSON.stringify(options.buildPayload());

    // Caller headers may override Content-Type; the identity headers always win
    const headers = new Headers({ 'Content-Type': 'application/json', ...options.headers });

    if (options.source) headers.set('X-Source', options.source);

    if (options.instanceId) headers.set('X-Instance-Id', options.instanceId);

    const init: RequestInit = { method: 'POST', headers, body };

    if (options.keepalive) init.keepalive = options.keepalive(body);

    const res = await fetch(`${options.endpoint}${options.path}`, init);

    return options.flow.recordResponse(res.status, res.headers.get('retry-after'));
  } catch {
    return false;
  }
}
