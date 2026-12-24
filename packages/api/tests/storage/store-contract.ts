import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { TelemetryStore } from '../../src/storage/store.js';
import type { LogEntry, MetricDataPoint, TraceSpan } from '../../src/types.js';

const T0 = 1_700_000_000_000;

function log(n: number, over: Partial<LogEntry> = {}): LogEntry {
  return {
    id: `log-${n}`,
    level: 30,
    levelLabel: 'info',
    time: T0 + n,
    msg: `message ${n}`,
    channel: 'app',
    data: { n },
    ...over,
  };
}

function point(n: number, over: Partial<MetricDataPoint> = {}): MetricDataPoint {
  return {
    name: 'http.duration',
    type: 'Gauge',
    channel: 'app',
    timeUnixNano: (T0 + n) * 1_000_000,
    value: n,
    attributes: {},
    ...over,
  };
}

function span(n: number, over: Partial<TraceSpan> = {}): TraceSpan {
  return {
    traceId: `trace-${n}`,
    spanId: `span-${n}`,
    name: 'GET /users',
    startTimeMs: T0 + n,
    endTimeMs: T0 + n + 10,
    durationMs: 10.25,
    channel: 'app',
    attributes: {},
    ...over,
  };
}

const ids = (logs: LogEntry[]) => logs.map((l) => l.id);

/**
 * What every storage engine must do. Run it from the engine's own test file;
 * `open` is called again on the same directory to check what survives a restart.
 */
export function describeStoreContract(
  engine: string,
  open: (directory: string) => TelemetryStore | Promise<TelemetryStore>,
  /** False: a row sent again is only recognized while its day is not archived. */
  { knowsArchivedRepeats = true } = {},
): void {
  describe(`${engine}: store contract`, () => {
    let directory: string;
    let store: TelemetryStore;

    beforeEach(async () => {
      directory = mkdtempSync(join(tmpdir(), 'abbacchio-store-'));
      store = await open(directory);
    });

    afterEach(async () => {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    });

    describe('logs', () => {
      it('returns every field of a log it was just given', async () => {
        const full = log(1, {
          namespace: 'db',
          data: { nested: { ok: true }, list: [1, 'two', null], text: 'ñandú 🚀' },
          traceId: 'abc',
          spanId: 'def',
          source: 'host',
          instanceId: 'one',
          sourceVerified: true,
        });

        store.insertLogs([full]);

        expect((await store.queryLogs()).logs).toEqual([full]);
      });

      it('returns the newest first, with the total of the filter', async () => {
        store.insertLogs([log(1), log(2), log(3), log(4, { channel: 'other' })]);

        const page = await store.queryLogs({ channel: 'app', limit: 2 });

        expect(ids(page.logs)).toEqual(['log-3', 'log-2']);
        expect(page.count).toBe(2);
        expect(page.total).toBe(3);
        expect(ids((await store.queryLogs({ order: 'asc', offset: 1, limit: 2 })).logs)).toEqual([
          'log-2',
          'log-3',
        ]);
      });

      it('filters by level, namespace and time', async () => {
        store.insertLogs([
          log(1, { namespace: 'db' }),
          log(2, { level: 50, levelLabel: 'error', namespace: 'db' }),
          log(3, { level: 50, levelLabel: 'error' }),
        ]);

        expect(ids((await store.queryLogs({ levels: ['error'] })).logs)).toEqual([
          'log-3',
          'log-2',
        ]);
        expect(ids((await store.queryLogs({ namespaces: ['db'] })).logs)).toEqual([
          'log-2',
          'log-1',
        ]);
        expect(ids((await store.queryLogs({ namespaces: ['(none)'] })).logs)).toEqual(['log-3']);
        expect(ids((await store.queryLogs({ since: T0 + 2, until: T0 + 2 })).logs)).toEqual([
          'log-2',
        ]);
      });

      it('searches the message and the data', async () => {
        store.insertLogs([
          log(1, { msg: 'connection timeout' }),
          log(2, { data: { reason: 'timeout' } }),
          log(3),
        ]);

        expect(ids((await store.queryLogs({ search: 'timeout' })).logs)).toEqual([
          'log-2',
          'log-1',
        ]);
      });

      it.skipIf(!knowsArchivedRepeats)('ignores a log whose id it already has', async () => {
        store.insertLogs([log(1)]);
        await store.queryLogs();
        store.insertLogs([log(1), log(2)]);

        expect((await store.queryLogs()).total).toBe(2);
        expect((await store.logCounts()).total).toBe(2);
      });

      it('pages forward and backward from an id, in the order logs arrived', async () => {
        // The clocks disagree with the arrival order: pages follow arrival.
        store.insertLogs([log(1, { time: T0 + 900 }), log(2), log(3), log(4)]);

        expect(ids(await store.logsAfter('log-2'))).toEqual(['log-3', 'log-4']);
        expect(ids(await store.logsAfter('log-4'))).toEqual([]);

        const page = await store.logsBefore('log-4', { limit: 2 });

        expect(ids(page.logs)).toEqual(['log-2', 'log-3']);
        expect(page.hasMore).toBe(true);
        expect(await store.logsBefore('log-2', { limit: 2 })).toMatchObject({ hasMore: false });
      });

      it('applies the filters while paging', async () => {
        store.insertLogs([
          log(1),
          log(2, { channel: 'other' }),
          log(3, { level: 50, levelLabel: 'error' }),
          log(4),
        ]);

        expect(ids(await store.logsAfter('log-1', { channel: 'app' }))).toEqual(['log-3', 'log-4']);
        expect(ids((await store.logsBefore('log-4', { levels: ['error'] })).logs)).toEqual([
          'log-3',
        ]);
      });

      it('starts from the oldest log when the id is gone', async () => {
        store.insertLogs([log(1), log(2)]);

        expect(ids(await store.logsAfter('pruned'))).toEqual(['log-1', 'log-2']);
      });

      it('counts by level and namespace, and lists the channels', async () => {
        store.insertLogs([
          log(1, { namespace: 'db' }),
          log(2, { level: 50, levelLabel: 'error' }),
          log(3, { channel: 'other' }),
        ]);

        expect(await store.logCounts('app')).toEqual({
          levels: { info: 1, error: 1 },
          namespaces: { db: 1, '(none)': 1 },
          total: 2,
        });
        expect((await store.logCounts()).total).toBe(3);
        expect(await store.channels()).toEqual(['app', 'other']);
      });
    });

    describe('spans and metrics', () => {
      it('selects the spans of a run by version, channel and window', async () => {
        const version = (v: string) => ({ attributes: { 'service.version': v } });

        store.insertSpans([
          span(1, version('1.0')),
          span(2, { ...version('2.0'), durationMs: 20.5, status: { code: 2, message: 'boom' } }),
          span(3, { ...version('2.0'), name: 'POST /users' }),
        ]);

        expect(await store.spanSamples('GET /users', { version: '2.0' })).toEqual({
          samples: [{ durationMs: 20.5, error: true }],
          truncated: false,
        });

        const window = { since: T0 + 1, until: T0 + 1 };

        expect((await store.spanSamples('GET /users', { windows: [window] })).samples).toHaveLength(
          1,
        );
        expect((await store.spanSamples('GET /users', { windows: [] })).samples).toEqual([]);
        expect((await store.spanSamples('GET /users', { channel: 'no' })).samples).toEqual([]);
      });

      it.skipIf(!knowsArchivedRepeats)('keeps the last version of a span sent twice', async () => {
        store.insertSpans([span(1)]);
        await store.spanNames({});
        store.insertSpans([span(1, { durationMs: 99 })]);

        expect((await store.spanSamples('GET /users', {})).samples).toEqual([
          { durationMs: 99, error: false },
        ]);
      });

      it('lists span names, most frequent first', async () => {
        store.insertSpans([span(1, { name: 'rare' }), span(2), span(3)]);

        expect(await store.spanNames({})).toEqual(['GET /users', 'rare']);
      });

      it('keeps the shape of a histogram', async () => {
        store.insertMetrics([
          point(1, {
            type: 'Histogram',
            unit: 'ms',
            count: 3,
            bucketCounts: [1, 2],
            explicitBounds: [10],
          }),
        ]);

        expect((await store.metricSamples('http.duration', {})).samples).toEqual([
          {
            type: 'Histogram',
            unit: 'ms',
            value: 1,
            count: 3,
            bucketCounts: [1, 2],
            explicitBounds: [10],
          },
        ]);
      });

      it('reads a window of points by prefix, oldest first, with their attributes', async () => {
        store.insertMetrics([
          point(3, { name: 'chrome.b' }),
          point(2, { name: 'chrome.a', attributes: { pid: 7 } }),
          point(1, { name: 'chrome.old' }),
          point(4, { name: 'http.duration' }),
        ]);

        const { samples } = await store.metricPointsSince('app', 'chrome.', T0 + 2);

        expect(samples.map((s) => s.name)).toEqual(['chrome.a', 'chrome.b']);
        expect(samples[0]).toMatchObject({ value: 2, attributes: { pid: 7 } });
      });

      it('lists versions across logs, metrics and spans', async () => {
        const attributes = { 'service.version': '1.0' };

        store.insertLogs([log(1, { data: attributes })]);
        store.insertMetrics([point(2, { attributes })]);
        store.insertSpans([span(3, { attributes })]);

        expect(await store.versions('app')).toEqual([
          {
            channel: 'app',
            version: '1.0',
            spans: 1,
            metricPoints: 1,
            logs: 1,
            firstSeen: T0 + 1,
            lastSeen: T0 + 3,
          },
        ]);
        expect(await store.versions('other')).toEqual([]);
      });
    });

    describe('periods', () => {
      const all = { since: T0, until: T0 + 100 };

      it('says what each channel sent, and since when', async () => {
        store.insertLogs([log(5), log(6), log(200)]);
        store.insertSpans([span(3), span(4, { channel: 'other' })]);

        expect(await store.activity(all)).toEqual([
          { channel: 'app', logs: 2, spans: 1, firstSeen: T0 + 3 },
          { channel: 'other', logs: 0, spans: 1, firstSeen: T0 + 4 },
        ]);
        expect(await store.activity({ ...all, channel: 'other' })).toHaveLength(1);
      });

      it('returns only errors of the period, newest first', async () => {
        const error = { level: 50, levelLabel: 'error' } as const;

        store.insertLogs([
          log(1, { ...error, namespace: 'db', data: { 'service.version': '1.0' }, traceId: 't' }),
          log(2),
          log(3, { level: 60, levelLabel: 'fatal' }),
          log(200, error),
          log(4, { ...error, channel: 'other' }),
        ]);

        expect(await store.errorLogs({ ...all, channel: 'app' })).toEqual({
          samples: [
            { time: T0 + 3, level: 60, msg: 'message 3', channel: 'app' },
            {
              time: T0 + 1,
              level: 50,
              msg: 'message 1',
              channel: 'app',
              namespace: 'db',
              traceId: 't',
              version: '1.0',
            },
          ],
          truncated: false,
        });
      });

      it('summarizes the durations of each span name', async () => {
        store.insertSpans(
          Array.from({ length: 100 }, (_, i) =>
            span(i, { durationMs: 100 - i, status: i < 3 ? { code: 2 } : undefined }),
          ),
        );

        // T0 is a multiple of 50: two periods of 50 spans, with medians 75 and 25.
        expect(await store.spanProfiles(all, 50)).toEqual([
          {
            channel: 'app',
            name: 'GET /users',
            count: 100,
            errors: 3,
            p50: 50,
            p95: 95,
            usualHighP50: 75,
            usualHighP95: null,
          },
        ]);
        expect(await store.spanProfiles({ ...all, channel: 'no' }, 50)).toEqual([]);
      });

      it('summarizes gauges in milliseconds, and no other metric', async () => {
        const slow = Array.from({ length: 40 }, (_, i) =>
          point(i, { name: 'ui.paint', unit: 'ms', value: i + 1 }),
        );

        store.insertMetrics([
          ...slow,
          point(1, { name: 'heap', unit: 'By' }),
          point(1, { name: 'hist', unit: 'ms', type: 'Histogram' }),
          point(500, { name: 'ui.paint', unit: 'ms', value: 9999 }),
        ]);

        expect(await store.gaugeProfiles({ ...all, channel: 'app' }, 50)).toEqual([
          {
            channel: 'app',
            name: 'ui.paint',
            count: 40,
            errors: 0,
            p50: 20,
            p95: 38,
            usualHighP50: 20,
            usualHighP95: null,
          },
        ]);
      });

      it('says which names appear in some buckets of time, and how often elsewhere', async () => {
        store.insertSpans([span(0), span(1), span(25), span(90), span(20, { channel: 'other' })]);
        store.insertMetrics([point(25, { name: 'opened' }), point(60, { name: 'never near' })]);

        const first = T0 / 10;

        expect(
          await store.occurrences({ ...all, channel: 'app' }, 10, [first, first + 2, first + 3]),
        ).toEqual({
          active: 4,
          names: [
            { source: 'metric', name: 'opened', total: 1, hits: [first + 2] },
            { source: 'span', name: 'GET /users', total: 3, hits: [first, first + 2] },
          ],
        });
        expect(await store.occurrences({ ...all, channel: 'app' }, 10, [])).toEqual({
          active: 0,
          names: [],
        });
      });
    });

    describe('SQL', () => {
      it('sees rows inserted just before', async () => {
        store.insertLogs([log(1), log(2)]);
        store.insertMetrics([point(1)]);
        store.insertSpans([span(1)]);

        const result = await store.executeSql(
          `SELECT (SELECT COUNT(*) FROM logs) AS logs,
                  (SELECT COUNT(*) FROM metrics) AS metrics,
                  (SELECT COUNT(*) FROM traces) AS traces`,
        );

        expect(result.rows).toEqual([{ logs: 2, metrics: 1, traces: 1 }]);
      });

      it.each(['DELETE FROM logs', 'SELECT 1; SELECT 2', "ATTACH 'x.db' AS x", ''])(
        'rejects %p',
        async (sql) => {
          await expect(store.executeSql(sql)).rejects.toThrow();
        },
      );
    });

    describe('deleting', () => {
      const fill = () => {
        for (const channel of ['app', 'other']) {
          store.insertLogs([log(1, { id: `${channel}-1`, channel })]);
          store.insertMetrics([point(1, { channel })]);
          store.insertSpans([span(1, { traceId: channel, channel })]);
        }
      };

      it.each(['clear', 'deleteChannel'] as const)(
        '%s removes one channel, including rows still queued',
        async (method) => {
          fill();
          await store[method]('app');

          expect(await store.channels()).toEqual(['other']);
          expect((await store.logCounts()).total).toBe(1);
          expect((await store.spanSamples('GET /users', {})).samples).toHaveLength(1);
          expect((await store.metricSamples('http.duration', {})).samples).toHaveLength(1);
        },
      );

      it('clear without a channel removes everything, and the store still works', async () => {
        fill();
        await store.clear();

        expect((await store.queryLogs()).total).toBe(0);
        expect(await store.spanNames({})).toEqual([]);

        store.insertLogs([log(5)]);

        expect(ids((await store.queryLogs()).logs)).toEqual(['log-5']);
      });
    });

    it('keeps everything across a restart, including rows still queued', async () => {
      store.insertLogs([log(1), log(2)]);
      store.insertMetrics([point(1)]);
      store.insertSpans([span(1)]);
      await store.close();
      store = await open(directory);

      expect(ids(await store.logsAfter('log-1'))).toEqual(['log-2']);
      expect((await store.logCounts()).total).toBe(2);
      expect((await store.metricSamples('http.duration', {})).samples).toHaveLength(1);
      expect(await store.spanNames({})).toEqual(['GET /users']);
    });
  });
}
