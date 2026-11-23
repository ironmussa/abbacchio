import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { FlowControl } from '../flow-control.js';
import { postOtlp } from '../http.js';
import {
  buildLogsPayload,
  buildMetricsPayload,
  buildResourceAttributes,
  resolveEndpoint,
  type AttributeEncoder,
} from '../otlp.js';

const toAttributes: AttributeEncoder = (obj) =>
  Object.entries(obj).map(([key, val]) => ({ key, value: { stringValue: String(val) } }));

const newFlow = (): FlowControl => new FlowControl({ maxBufferSize: 10, maxPointsPerSecond: 0 });

const fetchSpy = spyOn(globalThis, 'fetch');

afterEach(() => {
  fetchSpy.mockReset();
});

describe('resolveEndpoint', () => {
  it('defaults to the local API and strips the path from the legacy url option', () => {
    expect(resolveEndpoint({})).toBe('http://localhost:4000');
    expect(resolveEndpoint({ url: 'http://host:9000/api/logs' })).toBe('http://host:9000');
    expect(resolveEndpoint({ endpoint: 'http://a', url: 'http://b/x' })).toBe('http://a');
  });
});

describe('payload builders', () => {
  const resource = buildResourceAttributes('svc', { env: 'test' });

  it('maps pino levels to OTLP severities and moves extra fields to attributes', () => {
    const payload = buildLogsPayload(
      [{ level: 50, msg: 'boom', time: 1, user: 'ana' }, { msg: 'plain' }],
      { resource, scope: 'scope', toAttributes },
    );

    const [error, info] = payload.resourceLogs[0].scopeLogs[0].logRecords;

    expect(payload.resourceLogs[0].resource.attributes.map((a) => a.key)).toEqual([
      'service.name',
      'env',
    ]);
    expect(error).toMatchObject({
      severityNumber: 17,
      severityText: 'ERROR',
      timeUnixNano: '1000000',
    });
    expect(error.attributes).toEqual([{ key: 'user', value: { stringValue: 'ana' } }]);
    expect(info).toMatchObject({ severityNumber: 9, body: { stringValue: 'plain' } });
  });

  it('groups metric points by name', () => {
    const payload = buildMetricsPayload(
      [
        { name: 'hits', type: 'sum', value: 1 },
        { name: 'hits', type: 'sum', value: 2 },
        { name: 'temp', type: 'gauge', value: 20 },
      ],
      { resource, scope: 'scope', toAttributes },
    );

    const [hits, temp] = payload.resourceMetrics[0].scopeMetrics[0].metrics;

    expect(hits.sum?.dataPoints).toHaveLength(2);
    expect(temp.gauge?.dataPoints).toHaveLength(1);
  });
});

describe('postOtlp', () => {
  it('sends identity headers and the keepalive decision, and reports 429', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 429 }));

    const limited = await postOtlp({
      endpoint: 'http://x',
      path: '/v1/logs',
      buildPayload: () => ({ resourceLogs: [] }),
      headers: { Authorization: 'k' },
      source: 'host',
      instanceId: 'host:1',
      flow: newFlow(),
      keepalive: (body) => body.length < 100,
    });

    expect(limited).toBe(true);

    const [url, init] = fetchSpy.mock.calls[0];

    expect(url).toBe('http://x/v1/logs');
    expect(init).toMatchObject({ method: 'POST', body: '{"resourceLogs":[]}', keepalive: true });

    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      'content-type': 'application/json',
      authorization: 'k',
      'x-source': 'host',
      'x-instance-id': 'host:1',
    });
  });

  it('swallows payload encoding errors without sending', async () => {
    const limited = await postOtlp({
      endpoint: 'http://x',
      path: '/v1/logs',
      buildPayload: () => {
        throw new Error('cannot encode');
      },
      headers: {},
      flow: newFlow(),
    });

    expect(limited).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('swallows network errors', async () => {
    fetchSpy.mockRejectedValue(new Error('down'));

    const limited = await postOtlp({
      endpoint: 'http://x',
      path: '/v1/logs',
      buildPayload: () => ({ resourceLogs: [] }),
      headers: {},
      flow: newFlow(),
    });

    expect(limited).toBe(false);
  });
});
