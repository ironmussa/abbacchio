import { afterEach, describe, expect, it, mock } from 'bun:test';

import { callApiTool, isApiTool } from '../src/api-tools.js';

const target = { url: 'http://localhost:4000', key: 'secret' };
const realFetch = globalThis.fetch;

interface Call {
  url: string;
  apiKey: string | null;
}

function respondWith(status: number, body: string): Call[] {
  const calls: Call[] = [];

  // @ts-expect-error — mock global fetch
  globalThis.fetch = mock(async (url: string, init: RequestInit) => {
    calls.push({ url, apiKey: new Headers(init.headers).get('X-API-KEY') });

    return new Response(body, { status });
  });

  return calls;
}

function textOf(result: Awaited<ReturnType<typeof callApiTool>>): string {
  const [first] = result.content;

  return first.type === 'text' ? first.text : '';
}

describe('API-backed tools', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('knows which tools the HTTP API answers', () => {
    expect(isApiTool('compare_runs')).toBe(true);
    expect(isApiTool('list_versions')).toBe(true);
    expect(isApiTool('monitor_findings')).toBe(true);
    expect(isApiTool('search_logs')).toBe(false);
  });

  it('forwards the known arguments as query parameters, with the API key', async () => {
    const calls = respondWith(200, '{"verdict":"no_change"}');

    const result = await callApiTool(target, 'compare_runs', {
      source: 'span',
      name: 'db.query',
      baselineVersion: '1.0.0',
      candidateVersion: '1.1.0',
      threshold: 5,
      ignored: 'not a parameter',
      channel: '',
    });

    expect(calls).toEqual([
      {
        url: 'http://localhost:4000/api/compare?source=span&name=db.query&baselineVersion=1.0.0&candidateVersion=1.1.0&threshold=5',
        apiKey: 'secret',
      },
    ]);
    expect(JSON.parse(textOf(result))).toEqual({ verdict: 'no_change' });
    expect(result.isError).toBeUndefined();
  });

  it('asks the monitor for its findings', async () => {
    const calls = respondWith(200, '{"samples":0,"findings":[]}');

    await callApiTool(target, 'monitor_findings', { windowMinutes: 30, blockMs: 250 });

    expect(calls[0].url).toBe(
      'http://localhost:4000/api/monitor/findings?windowMinutes=30&blockMs=250',
    );
  });

  it('reports an API error instead of throwing', async () => {
    respondWith(400, '{"error":"Missing \\"name\\""}');

    const result = await callApiTool(target, 'compare_runs', { source: 'span' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('HTTP 400 from /api/compare');
    expect(textOf(result)).toContain('Missing');
  });

  it('says how to fix an unreachable API', async () => {
    // @ts-expect-error — mock global fetch
    globalThis.fetch = mock(async () => {
      throw new Error('connection refused');
    });

    const result = await callApiTool(target, 'list_versions', {});

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Could not reach the Abbacchio API at http://localhost:4000');
  });
});
