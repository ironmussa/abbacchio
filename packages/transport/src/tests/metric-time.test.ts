import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';

import { createClient } from '../client.js';

afterEach(() => {
  setSystemTime();
});

test('a metric keeps the time it was recorded, not the one of its batch', async () => {
  const fetched = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(async () => new Response('{}'), { preconnect: fetch.preconnect }),
  );

  const client = createClient({ endpoint: 'http://test:4002', batchSize: 1000, interval: 60_000 });

  setSystemTime(1_700_000_000_000);
  client.addMetric({ name: 'ui.long_frame', type: 'gauge', value: 300 });
  setSystemTime(1_700_000_002_000);
  client.addMetric({ name: 'ui.long_frame', type: 'gauge', value: 400 });
  setSystemTime(1_700_000_009_000);
  await client.flushMetrics(true);

  const body = String(fetched.mock.calls[0]?.[1]?.body);

  expect(body.match(/"timeUnixNano":"(\d+)"/g)).toEqual([
    '"timeUnixNano":"1700000000000000000"',
    '"timeUnixNano":"1700000002000000000"',
  ]);

  fetched.mockRestore();
  await client.close();
});
