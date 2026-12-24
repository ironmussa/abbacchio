import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { detectChanges, type ChangeOptions } from '../../src/lib/changes.js';
import { messagePattern } from '../../src/lib/message-pattern.js';
import { SqliteStore } from '../../src/storage/sqlite-store.js';
import type { LogEntry, MetricDataPoint, TraceSpan } from '../../src/types.js';

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;

let store: SqliteStore;
let sequence = 0;

beforeEach(() => {
  store = new SqliteStore({ path: ':memory:', ttlMs: 0, maxLogs: 0 });
});

afterEach(() => store.close());

function errors(count: number, hoursAgo: number, msg: string, over: Partial<LogEntry> = {}): void {
  store.insertLogs(
    Array.from({ length: count }, (_, i) => ({
      id: `log-${sequence++}`,
      level: 50,
      levelLabel: 'error' as const,
      time: NOW - hoursAgo * HOUR + i,
      msg: msg.replace('#', String(i)),
      channel: 'app',
      data: {},
      ...over,
    })),
  );
}

function spans(count: number, hoursAgo: number, over: Partial<TraceSpan> = {}): void {
  store.insertSpans(
    Array.from({ length: count }, (_, i) => {
      const startTimeMs = NOW - hoursAgo * HOUR + i;

      return {
        traceId: `trace-${sequence++}`,
        spanId: 'span',
        name: 'GET /users',
        startTimeMs,
        endTimeMs: startTimeMs,
        durationMs: 20,
        channel: 'app',
        attributes: {},
        ...over,
      };
    }),
  );
}

/** Points of a gauge, one every `everyMs` from `hoursAgo` on. */
function gauge(
  name: string,
  {
    count,
    hoursAgo,
    value,
    everyMs = 10_000,
    ...over
  }: {
    count: number;
    hoursAgo: number;
    value: number;
    everyMs?: number;
  } & Partial<Pick<MetricDataPoint, 'attributes' | 'unit'>>,
): void {
  store.insertMetrics(
    Array.from({ length: count }, (_, i) => ({
      name,
      type: 'Gauge' as const,
      unit: 'ms',
      channel: 'app',
      attributes: {},
      ...over,
      value,
      timeUnixNano: (NOW - hoursAgo * HOUR + i * everyMs) * 1_000_000,
    })),
  );
}

const detect = (over: Partial<ChangeOptions> = {}) =>
  detectChanges(store, { now: NOW, windowMinutes: 60, baselineDays: 7, limit: 20, ...over });

const kinds = async () => (await detect()).findings.map((f) => f.kind);

describe('detectChanges', () => {
  it('reports an error never seen before, grouped by its shape', async () => {
    errors(1, 48, 'something else');
    errors(3, 0.5, 'user # not found', { data: { 'service.version': '2.0' }, traceId: 't1' });

    expect((await detect()).findings).toEqual([
      expect.objectContaining({
        kind: 'new-error',
        pattern: 'user <n> not found',
        count: 3,
        before: 0,
        versions: ['2.0'],
        example: { msg: 'user 2 not found', time: NOW - HOUR / 2 + 2, traceId: 't1' },
      }),
    ]);
  });

  it('stays quiet about an error that happens as often as it used to', async () => {
    errors(10, 48, 'timeout');
    errors(10, 0.5, 'timeout');

    expect(await kinds()).toEqual([]);
  });

  it('reports an error more frequent than in any earlier hour, and when it began', async () => {
    errors(3, 48, 'timeout');
    errors(2, 20, 'timeout');
    errors(9, 0.5, 'timeout');

    expect((await detect()).findings).toEqual([
      expect.objectContaining({
        kind: 'more-errors',
        count: 9,
        before: 5,
        busiestBefore: 3,
        firstSeen: NOW - 48 * HOUR,
      }),
    ]);
  });

  it('claims nothing about a channel without history', async () => {
    errors(1, 48, 'old', { channel: 'other' });
    errors(5, 0.5, 'boom');

    const report = await detect();

    expect(report.findings).toEqual([]);
    expect(report.notJudged).toEqual(['app']);
    expect(report.activity).toEqual([
      { channel: 'app', logs: 5, spans: 0, firstSeen: NOW - HOUR / 2 },
    ]);
  });

  it('reports a slower median with both durations', async () => {
    spans(50, 48);
    spans(50, 0.5, { durationMs: 45 });

    const [finding] = (await detect()).findings;

    expect(finding).toMatchObject({
      kind: 'span-slower',
      summary: 'GET /users takes 45 ms (median), before 20 ms',
      now: { count: 50, p50: 45 },
      before: { count: 50, p50: 20 },
    });
  });

  it('ignores a span as slow as it already was in some earlier hours', async () => {
    for (let day = 1; day <= 4; day++) {
      spans(60, day * 24);
      spans(30, day * 24 + 5, { durationMs: 60 });
    }

    spans(50, 0.5, { durationMs: 55 });

    expect(await kinds()).toEqual([]);
  });

  it('ignores a slowdown of a few milliseconds, or measured a few times', async () => {
    spans(50, 48, { durationMs: 1 });
    spans(50, 0.5, { durationMs: 5 });
    spans(50, 48, { name: 'rare' });
    spans(5, 0.5, { name: 'rare', durationMs: 900 });

    expect(await kinds()).toEqual([]);
  });

  it('reports a slower tail when the median did not move', async () => {
    spans(200, 48);
    spans(180, 0.5);
    spans(20, 0.4, { durationMs: 400 });

    expect((await detect()).findings[0]?.summary).toBe(
      'GET /users takes 400 ms at p95, before 20 ms',
    );
  });

  it('reports a span that started to fail', async () => {
    spans(50, 48);
    spans(17, 0.5);
    spans(3, 0.4, { status: { code: 2 } });

    expect((await detect()).findings).toEqual([
      expect.objectContaining({
        kind: 'span-failing',
        summary: 'GET /users fails 15% of the time (3 of 20), before 0%',
      }),
    ]);
  });

  it('puts new and fatal errors first, and says how many it left out', async () => {
    spans(50, 48);
    spans(50, 0.5, { durationMs: 90 });
    errors(4, 0.5, 'common');
    errors(1, 0.5, 'crash', { level: 60, levelLabel: 'fatal' });

    expect((await detect()).findings.map((f) => f.summary)).toEqual([
      'Fatal error seen 1x, never before: crash',
      'Error seen 4x, never before: common',
      'GET /users takes 90 ms (median), before 20 ms',
    ]);
    expect(await detect({ limit: 1 })).toMatchObject({ omitted: 2 });
  });

  it('shows an empty window as no activity', async () => {
    errors(1, 48, 'old');

    expect(await detect()).toMatchObject({ activity: [], findings: [] });
  });
});

describe('messagePattern', () => {
  it.each([
    ['user 42 not found', 'user <n> not found'],
    ['took 120ms', 'took <n>ms'],
    ['job 3f2504e0-4f89-11d3-9a0c-0305e82c3301 failed', 'job <uuid> failed'],
    ['cannot read /home/u/a.ts', 'cannot read <path>'],
    ['[B] {"name":"TypeError","message":"X is not defined"}', '[B] TypeError: X is not defined'],
  ])('%s', (msg, pattern) => {
    expect(messagePattern(msg)).toBe(pattern);
  });
});

describe('pauses of the interface', () => {
  /** An hour of background work, so that an action near the pauses stands out. */
  const background = () => gauge('ui_poll', { count: 700, hoursAgo: 0.9, value: 1, everyMs: 4000 });

  const pauses = (hoursAgo = 0.9) =>
    gauge('ui.long_frame', { count: 10, hoursAgo, value: 400, everyMs: 60_000 });

  it('reports them with no history, by the action and by what was drawn', async () => {
    background();
    pauses();
    gauge('thread.open', { count: 10, hoursAgo: 0.9, value: 30, everyMs: 60_000 });

    gauge('ui.react_commit', {
      count: 10,
      hoursAgo: 0.9,
      value: 90,
      everyMs: 60_000,
      attributes: { surface: 'conversation' },
    });

    gauge('ui.react_commit', {
      count: 100,
      hoursAgo: 0.6,
      value: 20,
      attributes: { surface: 'sidebar' },
    });

    const report = await detect();

    expect(report.notJudged).toEqual([]);
    expect(report.notes).toEqual([]);

    expect(report.findings).toEqual([
      expect.objectContaining({
        kind: 'blocked',
        channel: 'app',
        name: 'ui.long_frame',
        count: 10,
        p95: 400,
        totalMs: 4000,
        usualBefore: 0,
        builds: [{ version: 'no version', pauses: 10 }],
        action: expect.objectContaining({ name: 'thread.open', source: 'metric', pausedShare: 1 }),
        rendering: [{ value: 'surface=conversation', pauses: 10 }],
      }),
    ]);
  });

  it('reports pauses that were always there, and how many were usual', async () => {
    pauses(30);
    pauses();

    expect((await detect()).findings).toEqual([
      expect.objectContaining({ kind: 'blocked', count: 10, usualBefore: 10 }),
    ]);
  });

  it('names no action when none stands out', async () => {
    background();
    pauses();

    const [finding] = (await detect()).findings;

    expect(finding).toMatchObject({ kind: 'blocked', count: 10 });
    expect(finding).not.toHaveProperty('action');
    expect(finding.summary).toContain('no action that stands out');
  });

  it('says so when the times are those of the batches', async () => {
    gauge('ui.long_frame', { count: 10, hoursAgo: 0.5, value: 400, everyMs: 0 });

    expect((await detect()).notes).toEqual([expect.stringContaining('app stamps its metrics')]);
  });

  it('separates the pauses of two actions', async () => {
    background();
    pauses(0.9);
    pauses(0.4);
    gauge('thread.open', { count: 10, hoursAgo: 0.9, value: 30, everyMs: 60_000 });
    gauge('menu.open', { count: 10, hoursAgo: 0.4, value: 30, everyMs: 60_000 });

    const { findings } = await detect();

    expect(findings.map((f) => f.kind === 'blocked' && [f.action?.name, f.count])).toEqual(
      expect.arrayContaining([
        ['thread.open', 10],
        ['menu.open', 10],
      ]),
    );
    expect(findings).toHaveLength(2);
  });

  it('ignores short or few pauses, and slow metrics that block nobody', async () => {
    gauge('ui.long_frame', { count: 50, hoursAgo: 0.5, value: 150 });
    gauge('ui.long_frame', { count: 4, hoursAgo: 0.3, value: 900 });
    gauge('http.client.duration', { count: 50, hoursAgo: 0.5, value: 900 });

    expect(await kinds()).toEqual([]);
  });
});

describe('gauges measured in milliseconds', () => {
  it('reports one that got slower, and no other unit', async () => {
    for (const unit of ['ms', 'By']) {
      gauge(`load.${unit}`, { count: 50, hoursAgo: 48, value: 100, unit });
      gauge(`load.${unit}`, { count: 50, hoursAgo: 0.5, value: 300, unit });
    }

    errors(1, 48, 'something else');

    expect((await detect()).findings).toEqual([
      expect.objectContaining({
        kind: 'metric-slower',
        name: 'load.ms',
        now: expect.objectContaining({ p50: 300 }),
      }),
    ]);
  });
});
