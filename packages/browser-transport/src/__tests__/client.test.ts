import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';

import { AbbacchioClient } from '../client.js';

describe('AbbacchioClient delivery', () => {
  let calls: { url: string; init: RequestInit }[];
  let nextStatus: number;

  beforeEach(() => {
    calls = [];
    nextStatus = 200;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });

        return new Response('{}', {
          status: nextStatus,
          headers: nextStatus === 429 ? { 'Retry-After': '60' } : {},
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const logMsgs = (i: number) =>
    JSON.parse(String(calls[i].init.body)).resourceLogs[0].scopeLogs[0].logRecords.map(
      (r: { body: { stringValue: string } }) => r.body.stringValue,
    );

  it('re-sends a rate-limited batch on close instead of dropping it', async () => {
    const client = new AbbacchioClient({ endpoint: 'http://test:4002', maxPointsPerSecond: 0 });

    nextStatus = 429;
    client.add({ level: 30, msg: 'first' });
    await client.flush();
    expect(calls).toHaveLength(1);

    nextStatus = 200;
    client.add({ level: 30, msg: 'second' });
    await client.close();

    expect(calls).toHaveLength(2);
    expect(logMsgs(1)).toEqual(['first', 'second']);
  });

  it('flushes with keepalive on pagehide, even while paused by a 429', async () => {
    const client = new AbbacchioClient({ endpoint: 'http://test:4002', maxPointsPerSecond: 0 });

    nextStatus = 429;
    client.add({ level: 30, msg: 'before unload' });
    await client.flush();

    nextStatus = 200;
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(calls[1].init.keepalive).toBe(true);
    expect(logMsgs(1)).toEqual(['before unload']);
    await client.close();
  });

  it('removes its unload listeners on close', async () => {
    const remove = vi.spyOn(window, 'removeEventListener');
    const client = new AbbacchioClient({ endpoint: 'http://test:4002' });
    await client.close();

    const removed = remove.mock.calls.map(([type]) => type);
    expect(removed).toContain('beforeunload');
    expect(removed).toContain('pagehide');

    // A closed client must not flush on a later unload.
    window.dispatchEvent(new Event('pagehide'));
    expect(calls).toHaveLength(0);
  });

  it('sends the logger name as an attribute, which the API uses as the namespace', async () => {
    const client = new AbbacchioClient({ endpoint: 'http://test:4002', maxPointsPerSecond: 0 });

    client.add({ level: 30, msg: 'hello', name: 'checkout' });
    await client.close();

    const record = JSON.parse(String(calls[0].init.body)).resourceLogs[0].scopeLogs[0]
      .logRecords[0];

    expect(record.attributes).toContainEqual({ key: 'name', value: { stringValue: 'checkout' } });
  });
});

describe('AbbacchioClient delivery warnings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('says once that a refused or unreachable server is dropping telemetry', async () => {
    // A CORS refusal reaches fetch as a bare network error.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new AbbacchioClient({ endpoint: 'http://test:4002', maxPointsPerSecond: 0 });

    client.add({ level: 30, msg: 'one' });
    await client.flush();
    client.add({ level: 30, msg: 'two' });
    await client.flush();

    const messages = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('not being delivered'));

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('cannot reach http://test:4002/v1/logs');
    expect(messages[0]).toContain('CORS_ORIGIN');
    await client.close();
  });

  it('reports a refusing status once, and nothing for a rate limit or success', async () => {
    let status = 401;

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status })),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new AbbacchioClient({ endpoint: 'http://test:4002', maxPointsPerSecond: 0 });

    const send = async () => {
      client.add({ level: 30, msg: 'x' });
      await client.flush();
    };

    await send();
    await send();
    status = 200;
    await send();

    const messages = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('not being delivered'));

    expect(messages).toEqual([expect.stringContaining('answered 401')]);
    await client.close();
  });
});
