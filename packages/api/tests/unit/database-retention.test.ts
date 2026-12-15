import { describe, it, expect, afterEach } from 'bun:test';

import { LogDatabase } from '../../src/lib/database.js';
import { LogBuffer } from '../../src/lib/log-buffer.js';
import type { MetricDataPoint, TraceSpan } from '../../src/types.js';

// pruneIfNeeded normally runs on a 30s timer; call it directly.
function prune(db: LogDatabase): void {
  db['pruneIfNeeded']();
}

function span(i: number): TraceSpan {
  return {
    traceId: `trace-${i}`,
    spanId: `span-${i}`,
    name: `op-${i}`,
    startTimeMs: 1000 + i,
    endTimeMs: 2000 + i,
    channel: 'svc',
    attributes: {},
  };
}

function metric(i: number, channel: string): MetricDataPoint {
  return {
    name: 'requests',
    type: 'Sum',
    channel,
    timeUnixNano: (1000 + i) * 1_000_000,
    value: i,
    attributes: {},
  };
}

describe('LogDatabase retention', () => {
  let db: LogDatabase;

  afterEach(() => db.close());

  it('queryAfterId resumes from the oldest surviving log when the cursor was pruned', () => {
    db = new LogDatabase({ path: process.env.SQLITE_PATH, maxLogs: 2, ttlMs: 0 });
    const buffer = new LogBuffer();
    const entries = [1, 2, 3, 4].map((i) => buffer.add({ level: 30, msg: `Log ${i}` }));
    db.insertBatch(entries);
    db.flush();

    prune(db); // keeps only Log 3 and Log 4
    expect(db.queryById(entries[0].id)).toBeNull();

    const logs = db.queryAfterId(entries[0].id);
    expect(logs.map((l) => l.msg).sort()).toEqual(['Log 3', 'Log 4']);
  });

  it('caps the traces table by count like logs and metrics', () => {
    db = new LogDatabase({ path: process.env.SQLITE_PATH, maxLogs: 2, ttlMs: 0 });
    db.queueSpanBatch([1, 2, 3, 4].map(span));
    db.flush();

    prune(db);

    const result = db.queryTraces({ order: 'asc' });
    expect(result.spans.map((s) => s.spanId)).toEqual(['span-3', 'span-4']);
  });

  it('caps each channel by itself: a noisy channel does not push out a quiet one', () => {
    db = new LogDatabase({ path: process.env.SQLITE_PATH, maxLogs: 2, ttlMs: 0 });
    const buffer = new LogBuffer();
    // The quiet channel wrote first; a table-wide cap of 2 would keep only the noisy one.
    const quiet = buffer.add({ level: 30, msg: 'quiet 1' }, 'server');
    const noisy = [1, 2, 3, 4].map((n) => buffer.add({ level: 30, msg: `noisy ${n}` }, 'client'));
    db.insertBatch([quiet, ...noisy]);
    db.queueSpanBatch([
      { ...span(0), channel: 'server' },
      ...[1, 2, 3, 4].map((n) => ({ ...span(n), channel: 'client' })),
    ]);
    db.queueMetricBatch([metric(0, 'server'), ...[1, 2, 3, 4].map((n) => metric(n, 'client'))]);
    db.flush();

    prune(db);

    const rows = (table: string) =>
      db['db']
        .prepare<{ channel: string; n: number }, []>(
          `SELECT channel, COUNT(*) AS n FROM ${table} GROUP BY channel ORDER BY channel`,
        )
        .all();

    const kept = [
      { channel: 'client', n: 2 },
      { channel: 'server', n: 1 },
    ];

    expect(rows('logs')).toEqual(kept);
    expect(rows('traces')).toEqual(kept);
    expect(rows('metrics')).toEqual(kept);
    expect(db.queryById(quiet.id)?.channel).toBe('server');
    expect(db.queryById(noisy[1].id)).toBeNull();
    expect(db.queryById(noisy[3].id)?.channel).toBe('client');
  });

  it('metrics and traces take their own caps, and fall back to the log cap', () => {
    db = new LogDatabase({
      path: process.env.SQLITE_PATH,
      maxLogs: 3,
      maxMetrics: 1,
      maxTraces: 0,
      ttlMs: 0,
    });
    db.queueSpanBatch([1, 2, 3, 4].map(span));
    db.queueMetricBatch([1, 2, 3, 4].map((n) => metric(n, 'svc')));
    db.flush();

    prune(db);

    const count = (table: string) =>
      db['db'].prepare<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n;

    expect(count('metrics')).toBe(1);
    // 0 = unlimited.
    expect(count('traces')).toBe(4);
  });
});
