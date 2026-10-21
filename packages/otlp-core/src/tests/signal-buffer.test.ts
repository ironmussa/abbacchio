import { describe, expect, it } from 'bun:test';

import { FlowControl } from '../flow-control.js';
import { SignalBuffer, type SignalBufferOptions } from '../signal-buffer.js';

interface Harness {
  buffer: SignalBuffer<number>;
  sent: number[][];
  /** Pending timer callbacks with their retry flag; run them by hand. */
  timers: { fn: () => void; retry: boolean }[];
  flow: FlowControl;
  state: { closed: boolean; rateLimited: boolean };
}

function harness(overrides: Partial<SignalBufferOptions<number>> = {}): Harness {
  const sent: number[][] = [];
  const timers: Harness['timers'] = [];
  const state = { closed: false, rateLimited: false };
  const flow = new FlowControl({ maxBufferSize: 100, maxPointsPerSecond: 0 });

  const buffer = new SignalBuffer<number>({
    flow,
    batchSize: () => 3,

    send: async (batch) => {
      sent.push(batch);

      return state.rateLimited;
    },

    armTimer: (fn, retry) => {
      timers.push({ fn, retry });

      return setTimeout(() => {}, 0);
    },

    isClosed: () => state.closed,
    ...overrides,
  });

  return { buffer, sent, timers, flow, state };
}

describe('SignalBuffer', () => {
  it('flushes as soon as a batch is full', async () => {
    const h = harness();

    h.buffer.addAll([1, 2, 3]);
    await Bun.sleep(0);

    expect(h.sent).toEqual([[1, 2, 3]]);
  });

  it('arms one timer for a partial batch and flushes when it fires', async () => {
    const h = harness();

    h.buffer.add(1);
    h.buffer.add(2);

    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].retry).toBe(false);

    h.timers[0].fn();
    await Bun.sleep(0);

    expect(h.sent).toEqual([[1, 2]]);
  });

  it('defers a flush with a retry timer while paused by a 429', async () => {
    const h = harness();

    h.buffer.add(1);
    h.flow.recordResponse(429, '60');
    h.buffer.cancelTimer();
    h.timers.length = 0;

    await h.buffer.flush();

    expect(h.sent).toHaveLength(0);
    expect(h.timers[0].retry).toBe(true);

    await h.buffer.flush(true);

    expect(h.sent).toEqual([[1]]);
  });

  it('requeues a rate-limited batch ahead of newer records and retries it', async () => {
    const h = harness();

    h.buffer.add(1);
    h.state.rateLimited = true;
    await h.buffer.flush();
    h.state.rateLimited = false;
    h.buffer.add(2);

    expect(h.timers.at(-1)?.retry).toBe(true);

    await h.buffer.flush(true);

    expect(h.sent.at(-1)).toEqual([1, 2]);
  });

  it('drops a rate-limited batch once closed', async () => {
    const h = harness();

    h.buffer.add(1);
    h.state.closed = true;
    h.state.rateLimited = true;
    await h.buffer.flush(true);
    h.state.rateLimited = false;
    await h.buffer.flush(true);

    expect(h.sent).toEqual([[1]]);
  });

  it('delegates a due flush to onFlushDue when given', () => {
    let due = 0;
    const h = harness({ onFlushDue: () => due++ });

    h.buffer.addAll([1, 2, 3]);

    expect(due).toBe(1);
    expect(h.sent).toHaveLength(0);
  });
});
