import { describe, expect, it, spyOn } from 'bun:test';

import { FlowControl } from '../flow-control.js';

describe('FlowControl', () => {
  it('admits up to maxPointsPerSecond and drops the rest', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const flow = new FlowControl({ maxBufferSize: 1000, maxPointsPerSecond: 3 });

    const admitted = [0, 0, 0, 0, 0].filter(() => flow.admit(0)).length;

    expect(admitted).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('drops once a buffer reaches maxBufferSize', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const flow = new FlowControl({ maxBufferSize: 2, maxPointsPerSecond: 0 });

    expect(flow.admit(1)).toBe(true);
    expect(flow.admit(2)).toBe(false);
    warn.mockRestore();
  });

  it('requeues a batch ahead of newer records, keeping the newest within the cap', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const flow = new FlowControl({ maxBufferSize: 3, maxPointsPerSecond: 0 });

    expect(flow.requeue([1, 2], [3, 4], false)).toEqual([2, 3, 4]);
    expect(flow.requeue([1, 2], [3], true)).toEqual([3]);
    warn.mockRestore();
  });

  it('pauses on 429, honoring Retry-After, and resumes after a success', () => {
    const flow = new FlowControl({ maxBufferSize: 10, maxPointsPerSecond: 0 });

    expect(flow.recordResponse(429, '60')).toBe(true);
    expect(flow.isPaused()).toBe(true);
    expect(flow.recordResponse(200, null)).toBe(false);
  });

  it('setLimits changes the cap at runtime', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const flow = new FlowControl({ maxBufferSize: 10, maxPointsPerSecond: 0 });

    flow.setLimits({ maxBufferSize: 1 });

    expect(flow.admit(1)).toBe(false);
    warn.mockRestore();
  });
});
