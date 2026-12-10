import { describe, it, expect } from 'bun:test';

import {
  longFramePoints,
  profilePoints,
  toOtlpMetrics,
  type MonitorPoint,
} from '../../src/monitor/chrome-monitor.js';
import { createTestApp } from '../helpers/test-app.js';

const MIB = 1024 ** 2;

/** Stores one reading of one renderer, as the monitor command would. */
async function ingest(
  app: ReturnType<typeof createTestApp>,
  channel: string,
  megabytes: number,
  atMs: number,
) {
  const points: MonitorPoint[] = [
    {
      name: 'chrome.process.private_bytes',
      unit: 'By',
      value: megabytes * MIB,
      attributes: { pid: 15184, kind: 'renderer' },
    },
  ];

  const response = await app.request('/v1/metrics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(toOtlpMetrics(points, channel, atMs)),
  });

  expect(response.status).toBe(200);
}

async function findings(app: ReturnType<typeof createTestApp>, query: string) {
  const response = await app.request(`/api/monitor/findings?${query}`);

  return { status: response.status, body: await response.json() };
}

describe('GET /api/monitor/findings', () => {
  it('says there is nothing to judge when no monitor wrote to the channel', async () => {
    const { status, body } = await findings(createTestApp(), 'channel=monitor-empty');

    expect(status).toBe(200);
    expect(body).toMatchObject({
      channel: 'monitor-empty',
      samples: 0,
      lastSampleAt: null,
      findings: [],
    });
  });

  it('judges the samples the monitor stored in the window', async () => {
    const app = createTestApp();
    const now = Date.now();

    await ingest(app, 'monitor-spike', 1600, now - 120_000);
    await ingest(app, 'monitor-spike', 2700, now - 60_000);
    await ingest(app, 'monitor-spike', 1650, now - 1_000);
    // Older than the window, and another channel: neither is read.
    await ingest(app, 'monitor-spike', 9000, now - 3 * 3_600_000);
    await ingest(app, 'monitor-other', 9000, now - 1_000);

    const { body } = await findings(app, 'channel=monitor-spike&windowMinutes=30');

    expect(body.samples).toBe(3);
    expect(body.lastSampleAt).toBeGreaterThan(now - 5_000);
    expect(body.findings).toHaveLength(1);
    expect(body.findings[0]).toMatchObject({ rule: 'memory-spike', subject: 'renderer pid 15184' });
  });

  it('takes thresholds from the query', async () => {
    const app = createTestApp();

    await ingest(app, 'monitor-limits', 900, Date.now() - 1_000);

    expect((await findings(app, 'channel=monitor-limits')).body.findings).toEqual([]);

    const strict = await findings(app, 'channel=monitor-limits&highMb=500');

    expect(strict.body.findings.map((f: { rule: string }) => f.rule)).toEqual(['memory-high']);
  });

  // Nothing found where nothing was read is not a clean result.
  it('says which sources the samples cover', async () => {
    const app = createTestApp();

    await ingest(app, 'monitor-coverage', 900, Date.now() - 1_000);

    expect((await findings(app, 'channel=monitor-coverage')).body.coverage).toEqual({
      tabs: false,
      profiles: false,
    });
  });

  it('reports a blocked main thread with the functions the profile stored', async () => {
    const app = createTestApp();

    const target = {
      id: 'T1',
      url: 'https://localhost:5173/grid?x=1',
      webSocketDebuggerUrl: 'ws://x',
    };

    const profile = profilePoints(target, {
      windowMs: 30_000,
      idleMs: 28_000,
      scriptMs: 1_800,
      nativeMs: 200,
      longestBlock: {
        startMs: 4_000,
        durationMs: 1_565,
        self: [{ function: 'renderRow', source: '/src/Row.tsx', line: 12, ms: 900 }],
        callers: [{ function: 'load', source: '/src/lib/avatar-cache.ts', line: 47, ms: 1_300 }],
      },
    });

    const points = [...longFramePoints(target, { longestMs: 1_580, count: 1 }), ...profile];

    const response = await app.request('/v1/metrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toOtlpMetrics(points, 'monitor-block', Date.now() - 1_000)),
    });

    expect(response.status).toBe(200);

    const { body } = await findings(app, 'channel=monitor-block');

    expect(body.coverage.profiles).toBe(true);
    expect(body.findings).toHaveLength(1);
    expect(body.findings[0]).toMatchObject({
      rule: 'main-thread-blocked',
      subject: 'https://localhost:5173/grid',
      details: [
        'work: renderRow (/src/Row.tsx:12) 900 ms',
        'under: load (/src/lib/avatar-cache.ts:47) 1,300 ms',
      ],
    });
    expect((await findings(app, 'channel=monitor-block&blockMs=2000')).body.findings).toEqual([]);
  });

  it('refuses a threshold that is not a positive number', async () => {
    const { status, body } = await findings(createTestApp(), 'windowMinutes=abc');

    expect(status).toBe(400);
    expect(body.error).toContain('windowMinutes');
  });
});
