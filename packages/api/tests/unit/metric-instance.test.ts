import { describe, expect, test } from 'bun:test';

import { parseOtlpMetrics } from '../../src/lib/otlp-parser';

const text = (key: string, stringValue: string) => ({ key, value: { stringValue } });

function attributesOf(
  metric: { name: string; unit?: string; own?: ReturnType<typeof text>[] },
  resource = [text('service.instance.id', 'proc-1'), text('service.version', 'v1')],
) {
  const dataPoints = [{ timeUnixNano: '1', asDouble: 5, attributes: metric.own ?? [] }];

  const [point] = parseOtlpMetrics(
    {
      resourceMetrics: [
        {
          resource: { attributes: resource },
          scopeMetrics: [
            { metrics: [{ name: metric.name, unit: metric.unit, gauge: { dataPoints } }] },
          ],
        },
      ],
    } as Parameters<typeof parseOtlpMetrics>[0],
    'default',
  );

  return point?.attributes;
}

describe('the process of a metric', () => {
  test('memory keeps it', () => {
    for (const name of ['runner.memory.rss_bytes', 'process.memory.usage', 'nodejs.heap_used'])
      expect(attributesOf({ name, unit: 'By' })).toEqual({
        'service.instance.id': 'proc-1',
        'service.version': 'v1',
      });
  });

  test('the rest does not, to keep rows small', () => {
    expect(attributesOf({ name: 'http.server.duration', unit: 'ms' })).toEqual({
      'service.version': 'v1',
    });
    expect(attributesOf({ name: 'response.size', unit: 'By' })).toEqual({
      'service.version': 'v1',
    });
  });

  test('a point that names its own process wins, and none is made up', () => {
    const memory = { name: 'process.memory.usage', unit: 'By' };

    expect(
      attributesOf({ ...memory, own: [text('service.instance.id', 'own')] })?.[
        'service.instance.id'
      ],
    ).toBe('own');
    expect(attributesOf(memory, [])).toEqual({});
  });
});
