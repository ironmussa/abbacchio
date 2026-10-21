import { describe, expect, it, spyOn } from 'bun:test';

import { createClient } from '../index.js';

describe('AbbacchioClient encoding errors', () => {
  it('drops a batch whose attributes cannot be encoded instead of rejecting', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const client = createClient({ endpoint: 'http://encoding-errors.test', batchSize: 100 });

    // String() throws on an object without a prototype, so encoding fails.
    client.add({ level: 30, msg: 'bad', attr: Object.create(null) });

    await expect(client.flushLogs()).resolves.toBeUndefined();
    // Other test files leave timers that call fetch, so only count this client's endpoint.
    const ownCalls = fetchSpy.mock.calls.filter(([url]) => String(url).startsWith('http://encoding-errors.test'));

    expect(ownCalls).toHaveLength(0);
    fetchSpy.mockRestore();
  });
});
