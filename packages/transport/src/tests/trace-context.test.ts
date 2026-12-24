import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';

import {
  activeTrace,
  createClient,
  createPinoStream,
  runWithTrace,
  traceHeaders,
  traceMixin,
  traceWithMemory,
  winstonTransport,
  withSpan,
  type AbbacchioClient,
} from '../index.js';

const ENDPOINT = 'http://trace-context.test';
const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

interface Sent {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  body?: { stringValue: string };
  status?: { code: number; message?: string };
  attributes: { key: string }[];
}

let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
let client: AbbacchioClient;

beforeEach(() => {
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(async () => new Response('{}'), { preconnect: () => {} }),
  );
  client = createClient({ endpoint: ENDPOINT, batchSize: 100, interval: 60_000 });
});

afterEach(async () => {
  await client.close();
  fetchSpy.mockRestore();
  setSystemTime();
});

const bodies = (path: string) =>
  fetchSpy.mock.calls.flatMap(([url, init]) =>
    String(url) === ENDPOINT + path ? [JSON.parse(String(init?.body))] : [],
  );

const sentLogs = (): Sent[] =>
  bodies('/v1/logs').flatMap((b) => b.resourceLogs[0].scopeLogs[0].logRecords);

const sentSpans = (): Sent[] =>
  bodies('/v1/traces').flatMap((b) => b.resourceSpans[0].scopeSpans[0].spans);

describe('trace context', () => {
  it('links logs to the span they are written in, also after an await', async () => {
    client.add({ msg: 'before' });
    await withSpan(client, 'job', async () => {
      await Bun.sleep(1);
      client.add({ msg: 'inside' });
    });
    await client.flush();

    const [before, inside] = sentLogs();
    const [span] = sentSpans();

    expect(before.traceId).toBeUndefined();
    expect(inside).toMatchObject({ traceId: span.traceId, spanId: span.spanId });
    expect(inside.attributes).toEqual([]);
  });

  it('keeps operations that overlap apart', async () => {
    await Promise.all(
      ['a', 'b'].map((name) =>
        withSpan(client, name, async () => {
          await Bun.sleep(2);
          client.add({ msg: name });
        }),
      ),
    );
    await client.flush();

    const traceOf = new Map(sentSpans().map((s) => [s.name, s.traceId]));

    expect(traceOf.get('a')).not.toBe(traceOf.get('b'));

    for (const log of sentLogs()) expect(log.traceId).toBe(traceOf.get(log.body?.stringValue));
  });

  it('continues the trace of the caller and passes it on', async () => {
    await withSpan(
      client,
      { name: 'GET /', traceparent: `00-${TRACE}-${SPAN}-01` },
      async (span) => {
        expect(traceHeaders()).toEqual({ traceparent: `00-${TRACE}-${span.spanId}-01` });
        await traceWithMemory(client, 'query', () => {});
      },
    );
    await client.flush();

    const [query, request] = sentSpans();

    expect(request).toMatchObject({ traceId: TRACE, parentSpanId: SPAN });
    expect(query).toMatchObject({ traceId: TRACE, parentSpanId: request.spanId });
  });

  it('starts a new trace when the header is not valid', async () => {
    const span = await withSpan(client, { name: 'GET /', traceparent: 'nonsense' }, (s) => s);

    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traceHeaders()).toEqual({});
  });

  it('marks a span as failed when it throws or says so', async () => {
    await expect(
      withSpan(client, 'throws', () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await withSpan(client, 'HTTP 500', (span) => span.fail('HTTP 500'));
    await client.flush();

    expect(sentSpans().map((s) => s.status)).toEqual([
      { code: 2, message: 'boom' },
      { code: 2, message: 'HTTP 500' },
    ]);
  });

  it('stops claiming what a timer does long after the operation ended', async () => {
    const seen: (string | undefined)[] = [];
    let later = () => {};

    await runWithTrace({ traceId: TRACE, spanId: SPAN }, async () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      later = resolve;
      void promise.then(() => seen.push(activeTrace()?.traceId));
    });
    setSystemTime(new Date(Date.now() + 60_000));
    later();
    await Bun.sleep(1);

    expect(seen).toEqual([undefined]);
  });

  it('works through the Winston transport, Pino streams and the Pino mixin', async () => {
    const winston = winstonTransport({ endpoint: ENDPOINT, interval: 60_000 });
    const pino = createPinoStream({ endpoint: ENDPOINT, interval: 60_000 });

    await runWithTrace({ traceId: TRACE, spanId: SPAN }, () => {
      winston.log({ level: 'info', message: 'winston' }, () => {});
      pino.write('{"level":30,"msg":"pino"}');
      expect(traceMixin()).toEqual({ traceId: TRACE, spanId: SPAN });
    });
    expect(traceMixin()).toEqual({});
    winston.close();
    pino.end();
    await Bun.sleep(5);

    expect(sentLogs().map((l) => [l.body?.stringValue, l.traceId])).toEqual([
      ['winston', TRACE],
      ['pino', TRACE],
    ]);
  });

  it('leaves a value that is not a trace id among the attributes', async () => {
    client.add({ msg: 'x', traceId: 'order-7' });
    await client.flush();

    expect(sentLogs()[0].traceId).toBeUndefined();
    expect(sentLogs()[0].attributes.map((a) => a.key)).toEqual(['traceId']);
  });
});
