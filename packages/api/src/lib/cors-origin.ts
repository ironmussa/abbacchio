/**
 * Which browser origins may call the API (`CORS_ORIGIN`).
 *
 * - unset or empty: any loopback origin (`localhost`, `127.0.0.1`, `[::1]`) on
 *   any port, over http or https. A browser app served by a local dev server
 *   or a local production build (any port) can send telemetry without
 *   configuration; a website on another host cannot read the API.
 * - `*`: any origin.
 * - a comma-separated list: exactly those origins.
 *
 * A refused origin is reported once through `onReject`, since the browser
 * only shows a CORS error in the page's own console and the telemetry is lost.
 */

/** Refused origins reported once each, up to this many. */
const MAX_REPORTED_ORIGINS = 100;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True for an http(s) origin on a loopback host, whatever the port. */
export function isLoopbackOrigin(origin: string): boolean {
  let url: URL;

  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  return (
    (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname)
  );
}

/** Hono's `cors({ origin })`: `*`, or a function returning the allowed origin. */
export type CorsOrigin = '*' | ((origin: string) => string | null);

export interface CorsPolicy {
  origin: CorsOrigin;
  /** How the policy reads, for the startup banner. */
  describe: string;
}

export function resolveCorsOrigin(
  configured: string | undefined,
  onReject: (origin: string, hint: string) => void = () => {},
): CorsPolicy {
  const value = configured?.trim() ?? '';

  if (value === '*') return { origin: '*', describe: '* (any origin)' };

  const list = value
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  const allows = list.length > 0 ? (origin: string) => list.includes(origin) : isLoopbackOrigin;

  const hint =
    list.length > 0
      ? `add it to CORS_ORIGIN (now: ${list.join(',')})`
      : 'only loopback origins are allowed by default; set CORS_ORIGIN to allow it';

  const reported = new Set<string>();

  return {
    describe:
      list.length > 0
        ? list.join(', ')
        : 'loopback origins (localhost, 127.0.0.1, [::1]) on any port',
    origin: (origin: string) => {
      if (!origin) return null;

      if (allows(origin)) return origin;

      // Bounded: a client can send any Origin header.
      if (!reported.has(origin) && reported.size < MAX_REPORTED_ORIGINS) {
        reported.add(origin);
        onReject(origin, hint);
      }

      return null;
    },
  };
}
