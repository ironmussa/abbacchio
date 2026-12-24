import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { detectChanges, type ChangeOptions } from '../../src/lib/changes.js';
import { messagePattern } from '../../src/lib/message-pattern.js';
import { SqliteStore } from '../../src/storage/sqlite-store.js';
import type { LogEntry, TraceSpan } from '../../src/types.js';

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
