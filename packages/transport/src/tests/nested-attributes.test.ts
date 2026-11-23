import { describe, expect, it, spyOn } from 'bun:test';

import { createClient, type LogRecord } from '../index.js';

const ENDPOINT = 'http://nested-attributes.test';

/** Attributes of the single log record sent to this test's endpoint. */
async function sentAttributes(log: LogRecord): Promise<Record<string, string | undefined>> {
  const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
  const client = createClient({ endpoint: ENDPOINT, batchSize: 100 });

  client.add({ level: 30, msg: 'm', ...log });
  await client.flushLogs();

  // Other test files leave timers that call fetch, so only count this client's endpoint.
  const call = fetchSpy.mock.calls.find(([url]) => String(url).startsWith(ENDPOINT));
  fetchSpy.mockRestore();

  const body = JSON.parse(String(call?.[1]?.body));

  const attributes: { key: string; value: { stringValue?: string } }[] =
    body.resourceLogs[0].scopeLogs[0].logRecords[0].attributes;

  return Object.fromEntries(attributes.map((a) => [a.key, a.value.stringValue]));
}

describe('AbbacchioClient nested attributes', () => {
  it('sends objects and arrays as JSON instead of "[object Object]"', async () => {
    const attrs = await sentAttributes({ user: { id: 7, roles: ['admin'] }, tags: ['a', 'b'] });

    expect(attrs.user).toBe('{"id":7,"roles":["admin"]}');
    expect(attrs.tags).toBe('["a","b"]');
  });

  it('keeps the name, message and stack of an Error', async () => {
    const attrs = await sentAttributes({ err: new TypeError('boom') });
    const err = JSON.parse(String(attrs.err));

    expect(err).toMatchObject({ name: 'TypeError', message: 'boom' });
    expect(err.stack).toContain('boom');
  });

  it('falls back to String() for values JSON cannot encode', async () => {
    interface Circular {
      self?: Circular;
    }

    const circular: Circular = {};
    circular.self = circular;

    const attrs = await sentAttributes({ circular, big: 10n });

    expect(attrs.circular).toBe('[object Object]');
    expect(attrs.big).toBe('10');
  });
});
