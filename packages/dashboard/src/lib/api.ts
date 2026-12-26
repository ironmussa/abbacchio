/**
 * Every request of the dashboard goes through `apiFetch`, which notices when
 * the server stops accepting this person.
 */

/** Why the server refused: no session, or a temporary password to replace. */
export type AccessProblem = 'signed-out' | 'password-change';

type Listener = (problem: AccessProblem) => void;

const listeners = new Set<Listener>();

/** Calls `listener` whenever a request is refused for lack of access. */
export function onAccessProblem(listener: Listener): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

async function accessProblem(response: Response): Promise<AccessProblem | null> {
  if (response.status === 401) return 'signed-out';

  if (response.status !== 403) return null;

  const body = await response
    .clone()
    .json()
    .catch(() => null);

  return body?.code === 'PASSWORD_CHANGE_REQUIRED' ? 'password-change' : null;
}

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  const problem = await accessProblem(response);

  if (problem) for (const listener of listeners) listener(problem);

  return response;
}

/** A refusal of the server, with the code that `account:errors` translates. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  const body = await response.json().catch(() => null);

  return new ApiError(
    response.status,
    body?.code ?? 'UNKNOWN',
    body?.message ?? response.statusText,
  );
}

/** Fields of a request about accounts. */
export interface RequestBody {
  [field: string]: string | number | boolean | string[] | null | undefined;
}

/** Sends JSON with `fetchFn` and returns the answer; throws ApiError when it is refused. */
export async function sendJson<Answer>(
  method: string,
  path: string,
  body?: RequestBody,
  fetchFn: typeof apiFetch = apiFetch,
): Promise<Answer> {
  const response = await fetchFn(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) throw await toApiError(response);

  // SAFETY: each caller names the answer of the route it calls (docs/api.md).
  return (await response.json()) as Answer;
}
