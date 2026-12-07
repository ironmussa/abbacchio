import { describe, it, expect } from 'bun:test';

import { nextLogId } from '../../src/lib/log-id.js';

describe('nextLogId', () => {
  it('returns unique 21-character ids', () => {
    const ids = Array.from({ length: 5000 }, () => nextLogId());

    expect(new Set(ids).size).toBe(5000);
    expect(ids.every((id) => id.length === 21)).toBe(true);
  });

  it('returns ids that sort in creation order', () => {
    const ids = Array.from({ length: 5000 }, () => nextLogId());

    expect(ids.toSorted()).toEqual(ids);
  });

  it('starts with the creation time in hex milliseconds', () => {
    const before = Date.now();
    const time = parseInt(nextLogId().slice(0, 11), 16);

    expect(time).toBeGreaterThanOrEqual(before);
    expect(time).toBeLessThanOrEqual(Date.now());
  });
});
