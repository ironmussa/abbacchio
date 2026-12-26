/** Requests to the Abbacchio server, with errors that say what to fix. */

export interface ApiTarget {
  /** Base URL of the API, without a trailing slash. */
  url: string;
  /** Sent as X-API-KEY when the server requires one. */
  key?: string;
}

function whatToFix({ url, key }: ApiTarget, status: number, answer: string): string | null {
  if (status === 401) {
    return key
      ? `The server at ${url} refused the key: check that ABBACCHIO_API_KEY is right and that nobody revoked it.`
      : `The server at ${url} needs a key: set ABBACCHIO_API_KEY.`;
  }

  if (status !== 403) return null;

  if (answer.includes('ENABLE_SQL_ENDPOINT')) {
    return `The server at ${url} has SQL queries turned off, and the tools need them: set ENABLE_SQL_ENDPOINT=true on the server.`;
  }

  return `The server at ${url} does not let this key read: set ABBACCHIO_API_KEY to a key with read permission. It answered: ${answer}`;
}

/** The body of a successful answer. A `body` is sent as JSON with POST. */
export async function requestServer(
  target: ApiTarget,
  path: string,
  body?: { sql: string },
): Promise<string> {
  const headers = new Headers();

  if (target.key) headers.set('X-API-KEY', target.key);

  if (body) headers.set('Content-Type', 'application/json');

  const response = await fetch(`${target.url}${path}`, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body && JSON.stringify(body),
    // Following one would send the key to another address, and turn a POST into a GET.
    redirect: 'manual',
  }).catch((err) => {
    const reason = err instanceof Error ? err.message : String(err);

    throw new Error(
      `Could not reach the Abbacchio API at ${target.url} (${reason}). Start it or set ABBACCHIO_URL.`,
      { cause: err },
    );
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      `${target.url} redirects to ${response.headers.get('Location')}: set ABBACCHIO_URL to the address the server answers on.`,
    );
  }

  const text = await response.text();

  if (response.ok) return text;

  const message =
    whatToFix(target, response.status, text) ?? `HTTP ${response.status} from ${path}: ${text}`;

  // The answer comes from outside: whatever it repeats, the key stays out of the conversation.
  throw new Error(target.key ? message.replaceAll(target.key, '***') : message);
}
