import { afterEach, describe, expect, it } from 'bun:test';

import { ApiError, apiFetch, onAccessProblem, sendJson, type AccessProblem } from '../src/lib/api';

interface Body {
  [field: string]: string | boolean;
}

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const answer = (status: number, body?: Body) => {
  globalThis.fetch = Object.assign(async () => Response.json(body ?? {}, { status }), {
    preconnect: () => {},
  });
};

async function problemsOf(status: number, body?: Body): Promise<AccessProblem[]> {
  const problems: AccessProblem[] = [];
  const stop = onAccessProblem((problem) => problems.push(problem));

  answer(status, body);
  await apiFetch('/api/logs');
  stop();
  await apiFetch('/api/logs');

  return problems;
}

describe('apiFetch', () => {
  it('reports a lost session and a pending password change, and nothing else', async () => {
    expect(await problemsOf(200)).toEqual([]);
    expect(await problemsOf(500)).toEqual([]);
    expect(await problemsOf(401)).toEqual(['signed-out']);
    expect(await problemsOf(403, { code: 'PASSWORD_CHANGE_REQUIRED' })).toEqual([
      'password-change',
    ]);
    expect(await problemsOf(403, { code: 'PERMISSION_REQUIRED' })).toEqual([]);
  });

  it('leaves the answer readable', async () => {
    answer(403, { code: 'PASSWORD_CHANGE_REQUIRED' });

    expect(await (await apiFetch('/api/logs')).json()).toEqual({
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
  });
});

describe('sendJson', () => {
  it('returns the answer, or throws the code of the refusal', async () => {
    answer(200, { success: true });
    expect(await sendJson<object>('POST', '/api/x', {})).toEqual({ success: true });

    answer(409, { code: 'LAST_ADMIN', message: 'There must be an admin' });

    const failure = await sendJson('DELETE', '/api/users/1').catch((error) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, code: 'LAST_ADMIN' });
  });
});
