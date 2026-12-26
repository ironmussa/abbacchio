import { afterEach, describe, expect, it } from 'bun:test';

import { callApiTool } from '../src/api-tools.js';
import { ServerSource } from '../src/source.js';
import { callTool } from '../src/tools.js';

const KEY = 'abb_the-secret-key';

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(() => server?.stop(true));

/** What a tool that queries SQL and one that asks the API say when the server answers this. */
async function errorsOf(answer: () => Response, key?: string): Promise<string[]> {
  server = Bun.serve({ port: 0, fetch: answer });

  const target = { url: `http://localhost:${server.port}`, key };

  const results = [
    await callTool(new ServerSource(target, 'sqlite'), 'search_logs', { query: 'x' }),
    await callApiTool(target, 'list_versions', {}),
  ];

  expect(results.map((result) => result.isError)).toEqual([true, true]);

  return results.map((result) => JSON.stringify(result.content));
}

describe('errors of a server that refuses', () => {
  it('asks to check the key it refused, or to set one', async () => {
    const refuse = () => Response.json({ error: 'Unauthorized' }, { status: 401 });

    for (const error of await errorsOf(refuse, KEY)) {
      expect(error).toContain('check that ABBACCHIO_API_KEY');
    }

    for (const error of await errorsOf(refuse)) expect(error).toContain('set ABBACCHIO_API_KEY');
  });

  it('asks for a key that can read', async () => {
    const refuse = () =>
      Response.json(
        { code: 'PERMISSION_REQUIRED', message: 'These credentials do not have read permission' },
        { status: 403 },
      );

    for (const error of await errorsOf(refuse, KEY)) {
      expect(error).toContain('ABBACCHIO_API_KEY to a key with read permission');
      expect(error).toContain('do not have read permission');
    }
  });

  it('names the setting that turns SQL on', async () => {
    const refuse = () =>
      Response.json(
        { error: 'SQL endpoint is disabled. Set ENABLE_SQL_ENDPOINT=true.' },
        { status: 403 },
      );

    for (const error of await errorsOf(refuse, KEY)) {
      expect(error).toContain('ENABLE_SQL_ENDPOINT=true on the server');
      expect(error).not.toContain('ABBACCHIO_API_KEY');
    }
  });

  it('never repeats the key, even when the server does', async () => {
    for (const status of [400, 401, 403, 500]) {
      const echo = (await errorsOf(() => new Response(`bad ${KEY}`, { status }), KEY)).join();

      expect(echo).not.toContain(KEY);
    }
  });

  it('does not follow a redirect with the key', async () => {
    const redirect = () => Response.redirect('https://logs.example.com/', 301);

    for (const error of await errorsOf(redirect, KEY)) {
      expect(error).toContain('redirects to https://logs.example.com/: set ABBACCHIO_URL');
    }
  });
});
