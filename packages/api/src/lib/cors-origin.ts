const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True for an http(s) origin on this machine, on any port. */
function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);

    return (
      (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * The `origin` option for hono/cors. `*` allows every origin, a comma-separated
 * list allows exactly those, and no value allows any loopback origin, so a
 * browser app on any local port can send telemetry without configuration.
 */
export function resolveCorsOrigin(
  value: string | undefined,
): string | string[] | ((origin: string) => string | null) {
  if (value === '*') return '*';

  const list = (value ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  if (list.length > 0) return list;

  return (origin) => (isLoopbackOrigin(origin) ? origin : null);
}
