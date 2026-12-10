import { describe, expect, test } from 'bun:test';

import { resolveCorsOrigin } from '../../src/lib/cors-origin.js';

describe('resolveCorsOrigin', () => {
  test('without a value, allows loopback origins on any port', () => {
    const origin = resolveCorsOrigin(undefined) as (o: string) => string | null;
    expect(origin('http://localhost:3001')).toBe('http://localhost:3001');
    expect(origin('https://localhost:5173')).toBe('https://localhost:5173');
    expect(origin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(origin('http://[::1]:3000')).toBe('http://[::1]:3000');
  });

  test('without a value, rejects other hosts and malformed origins', () => {
    const origin = resolveCorsOrigin('') as (o: string) => string | null;
    expect(origin('https://evil.example')).toBeNull();
    expect(origin('http://localhost.evil.example')).toBeNull();
    expect(origin('null')).toBeNull();
  });

  test('keeps * and explicit lists', () => {
    expect(resolveCorsOrigin('*')).toBe('*');
    expect(resolveCorsOrigin('https://a.dev, https://b.dev')).toEqual([
      'https://a.dev',
      'https://b.dev',
    ]);
  });
});
