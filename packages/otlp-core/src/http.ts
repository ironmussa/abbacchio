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
  /**
   * Told when the request did not reach the server (network error, which is
   * also how a CORS refusal looks) or the server answered an error other than
   * 429. Telemetry is dropped silently otherwise.
   */
  onDeliveryProblem?: (problem: DeliveryProblem) => void;
}

/** Why an export was not delivered: unreachable, or the server's error status. */
export type DeliveryProblem =
  | { kind: 'unreachable'; message: string }
  | { kind: 'status'; status: number };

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

    let res: Response;

    try {
      res = await fetch(`${options.endpoint}${options.path}`, init);
    } catch (error) {
      options.onDeliveryProblem?.({
        kind: 'unreachable',
        message: error instanceof Error ? error.message : String(error),
      });

      return false;
    }

    if (!res.ok && res.status !== 429)
      options.onDeliveryProblem?.({ kind: 'status', status: res.status });

    return options.flow.recordResponse(res.status, res.headers.get('retry-after'));
  } catch {
    return false;
  }
}
