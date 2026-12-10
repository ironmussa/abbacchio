import { describe, it, expect } from 'bun:test';

import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { isLoopbackOrigin, resolveCorsOrigin } from '../../src/lib/cors-origin.js';

const allowed = (configured: string | undefined, origin: string) => {
  const { origin: policy } = resolveCorsOrigin(configured);

  return policy === '*' ? '*' : policy(origin);
};

describe('isLoopbackOrigin', () => {
  it.each([
    'http://localhost:3001',
    'http://localhost:5173',
    'https://localhost:5173',
    'http://127.0.0.1:8080',
    'http://[::1]:3000',
    'http://localhost',
  ])('accepts %s', (origin) => {
    expect(isLoopbackOrigin(origin)).toBe(true);
  });

  it.each([
    'https://example.com',
    'http://localhost.example.com',
    'http://192.168.1.10:3001',
    'file://localhost',
    'null',
    '',
  ])('refuses %s', (origin) => {
    expect(isLoopbackOrigin(origin)).toBe(false);
  });
});

describe('resolveCorsOrigin', () => {
  it('allows any local port when CORS_ORIGIN is unset', () => {
    // A production build served by a local server on its own port (here 3001)
    // used to be refused: only 4001 and 5173 were listed.
    expect(allowed(undefined, 'http://localhost:3001')).toBe('http://localhost:3001');
    expect(allowed('', 'http://127.0.0.1:4173')).toBe('http://127.0.0.1:4173');
    expect(allowed(undefined, 'https://evil.example')).toBeNull();
  });

  it('allows exactly the configured list', () => {
    const list = 'https://dash.example.com, http://localhost:5173';

    expect(allowed(list, 'https://dash.example.com')).toBe('https://dash.example.com');
    expect(allowed(list, 'http://localhost:5173')).toBe('http://localhost:5173');
    expect(allowed(list, 'http://localhost:3001')).toBeNull();
  });

  it('keeps * as any origin', () => {
    expect(allowed('*', 'https://anything.example')).toBe('*');
  });

  it('reports each refused origin once, with what to change', () => {
    const reports: string[] = [];

    const { origin } = resolveCorsOrigin('http://localhost:5173', (o, hint) =>
      reports.push(`${o} ${hint}`),
    );

    const policy = origin as (o: string) => string | null;

    policy('http://localhost:3001');
    policy('http://localhost:3001');
    policy('http://localhost:5173');
    policy('https://other.example');

    expect(reports).toEqual([
      'http://localhost:3001 add it to CORS_ORIGIN (now: http://localhost:5173)',
      'https://other.example add it to CORS_ORIGIN (now: http://localhost:5173)',
    ]);
  });

  it('stops reporting after a bounded number of origins', () => {
    let reports = 0;
    const { origin } = resolveCorsOrigin(undefined, () => reports++);
    const policy = origin as (o: string) => string | null;

    for (let i = 0; i < 500; i++) policy(`https://site-${i}.example`);

    expect(reports).toBe(100);
  });

  it('answers a browser preflight from a local production build', async () => {
    const app = new Hono();

    app.use('*', cors({ origin: resolveCorsOrigin(undefined).origin }));
    app.post('/v1/logs', (c) => c.json({}));

    const preflight = (origin: string) =>
      app.request('/v1/logs', {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
      });

    expect(
      (await preflight('http://localhost:3001')).headers.get('access-control-allow-origin'),
    ).toBe('http://localhost:3001');
    expect(
      (await preflight('https://evil.example')).headers.get('access-control-allow-origin'),
    ).toBeNull();
  });
});
