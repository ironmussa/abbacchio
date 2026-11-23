import { describe, it, expect } from 'bun:test';

import {
  buildNewerLogsParams,
  buildOlderLogsParams,
  fetchLogsPage,
  matchesServerFilters,
  planLogsFetch,
  prependOlderLogs,
  reconnectDelay,
  serverFiltersKey,
} from '../src/lib/log-paging';
import { appendLogs } from '../src/lib/log-window';
import type { JsonObject, LogEntry, LogLevelLabel } from '../src/types';

const log = (id: number, levelLabel: LogLevelLabel = 'info', namespace?: string): LogEntry => ({
  id: String(id),
  level: 30,
  levelLabel,
  time: id,
  msg: `m${id}`,
  channel: 'c',
  data: {},
  namespace,
});

const ids = (logs: LogEntry[]) => logs.map((l) => Number(l.id));

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => log(from + i));

/** A fetch stand-in that records the requested URLs and answers with one canned response */
function fakeFetch(body: JsonObject | string, status = 200) {
  const urls: string[] = [];

  const fetchFn = async (url: string) => {
    urls.push(url);

    return new Response(JSON.stringify(body), { status });
  };

  return { urls, fetchFn };
}

const pageBody = (logs: LogEntry[], extra: JsonObject = {}): JsonObject => ({
  logs: logs.map((l) => ({
    id: l.id,
    level: l.level,
    levelLabel: l.levelLabel,
    time: l.time,
    msg: l.msg,
    channel: l.channel,
    data: l.data,
  })),
  ...extra,
});

describe('planLogsFetch', () => {
  const gate = {
    isInitialLoad: false,
    initialLoadDone: true,
    lastLogId: null,
    fetchInFlight: false,
  };

  it('runs a full fetch for the initial load of a fresh channel', () => {
    expect(planLogsFetch({ ...gate, isInitialLoad: true, initialLoadDone: false })).toBe('full');
  });

  it('skips polling and reconnect calls until the initial load is done (e.g. right after a channel switch)', () => {
    expect(planLogsFetch({ ...gate, initialLoadDone: false })).toBe('skip');
    expect(planLogsFetch({ ...gate, initialLoadDone: false, lastLogId: '5' })).toBe('skip');
  });

  it('backfills with afterId once logs are held (SSE reconnect)', () => {
    expect(planLogsFetch({ ...gate, lastLogId: '42' })).toBe('incremental');
    expect(planLogsFetch({ ...gate, lastLogId: '42', fetchInFlight: true })).toBe('incremental');
  });

  it('skips a second full fetch while one is in flight', () => {
    expect(planLogsFetch({ ...gate, fetchInFlight: true })).toBe('skip');
    expect(planLogsFetch({ ...gate, isInitialLoad: true, fetchInFlight: true })).toBe('skip');
    expect(planLogsFetch(gate)).toBe('full');
  });
});

describe('buildNewerLogsParams', () => {
  it('requests the newest page for the channel when no cursor is held', () => {
    expect(buildNewerLogsParams('my app', null, undefined).toString()).toBe('channel=my+app');
  });

  it('adds afterId for a backfill', () => {
    expect(buildNewerLogsParams('c', '42', undefined).toString()).toBe('channel=c&afterId=42');
  });

  it('applies non-empty server filters and ignores empty ones', () => {
    const params = buildNewerLogsParams('c', '7', {
      levels: ['error', 'warn'],
      namespaces: ['db'],
    });

    expect(params.toString()).toBe('channel=c&afterId=7&levels=error%2Cwarn&namespaces=db');
    expect(buildNewerLogsParams('c', null, { levels: [], namespaces: [] }).toString()).toBe(
      'channel=c',
    );
    expect(buildNewerLogsParams('c', null, { namespaces: ['a', 'b'] }).get('namespaces')).toBe(
      'a,b',
    );
  });
});

describe('buildOlderLogsParams', () => {
  it('requests a 500-row page before the oldest held id, with filters', () => {
    expect(buildOlderLogsParams('c', '100', undefined).toString()).toBe(
      'channel=c&beforeId=100&limit=500',
    );
    expect(buildOlderLogsParams('c', '100', { levels: ['error'] }).toString()).toBe(
      'channel=c&beforeId=100&limit=500&levels=error',
    );
  });
});

describe('fetchLogsPage', () => {
  it('GETs /api/logs with the query and returns the parsed page', async () => {
    const { urls, fetchFn } = fakeFetch(pageBody(range(1, 2), { total: 10 }));

    const page = await fetchLogsPage(
      fetchFn,
      buildNewerLogsParams('c', null, { levels: ['info'] }),
    );

    expect(urls).toEqual(['/api/logs?channel=c&levels=info']);
    expect(page && ids(page.logs)).toEqual([1, 2]);
    expect(page?.total).toBe(10);
    expect(page?.hasMore).toBe(false);
  });

  it('passes hasMore through for backward pages', async () => {
    const { fetchFn } = fakeFetch(pageBody(range(1, 2), { hasMore: true }));
    expect((await fetchLogsPage(fetchFn, buildOlderLogsParams('c', '3', undefined)))?.hasMore).toBe(
      true,
    );
  });

  it('defaults a body without logs to an empty page', async () => {
    const { fetchFn } = fakeFetch({});
    expect(await fetchLogsPage(fetchFn, new URLSearchParams())).toEqual({
      logs: [],
      total: undefined,
      hasMore: false,
    });
  });

  it('returns null for a non-OK response so the caller keeps its state', async () => {
    const { fetchFn } = fakeFetch({ error: 'boom' }, 500);
    expect(await fetchLogsPage(fetchFn, new URLSearchParams())).toBeNull();
  });

  it('propagates network and JSON errors to the caller', async () => {
    const failing = async (): Promise<Response> => {
      throw new Error('offline');
    };

    await expect(fetchLogsPage(failing, new URLSearchParams())).rejects.toThrow('offline');

    const garbage = async () => new Response('not json', { status: 200 });
    await expect(fetchLogsPage(garbage, new URLSearchParams())).rejects.toThrow();
  });
});

describe('prependOlderLogs', () => {
  it('prepends the older page in chronological order', () => {
    expect(ids(prependOlderLogs(range(4, 6), range(1, 3)))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('skips ids already held', () => {
    expect(ids(prependOlderLogs(range(3, 5), range(1, 4)))).toEqual([1, 2, 3, 4, 5]);
  });

  it('returns the same array when nothing is new (no re-render)', () => {
    const prev = range(1, 3);
    expect(prependOlderLogs(prev, range(2, 3))).toBe(prev);
    expect(prependOlderLogs(prev, [])).toBe(prev);
  });
});

describe('matchesServerFilters', () => {
  it('keeps everything without filters', () => {
    expect(matchesServerFilters(log(1, 'debug', 'db'), undefined)).toBe(true);
    expect(matchesServerFilters(log(1, 'debug', 'db'), { levels: [], namespaces: [] })).toBe(true);
  });

  it('filters by level', () => {
    expect(matchesServerFilters(log(1, 'error'), { levels: ['error', 'fatal'] })).toBe(true);
    expect(matchesServerFilters(log(1, 'info'), { levels: ['error', 'fatal'] })).toBe(false);
  });

  it('filters by namespace but lets logs without a namespace through', () => {
    const filters = { namespaces: ['db'] };
    expect(matchesServerFilters(log(1, 'info', 'db'), filters)).toBe(true);
    expect(matchesServerFilters(log(1, 'info', 'http'), filters)).toBe(false);
    expect(matchesServerFilters(log(1, 'info'), filters)).toBe(true);
  });

  it('requires both filters to match', () => {
    const filters = { levels: ['error'], namespaces: ['db'] };
    expect(matchesServerFilters(log(1, 'error', 'db'), filters)).toBe(true);
    expect(matchesServerFilters(log(1, 'error', 'http'), filters)).toBe(false);
    expect(matchesServerFilters(log(1, 'info', 'db'), filters)).toBe(false);
  });
});

describe('serverFiltersKey', () => {
  it('is empty without filters and ignores selection order', () => {
    expect(serverFiltersKey(undefined)).toBe('');
    expect(serverFiltersKey({})).toBe('|');
    expect(serverFiltersKey({ levels: ['warn', 'error'], namespaces: ['b', 'a'] })).toBe(
      serverFiltersKey({ levels: ['error', 'warn'], namespaces: ['a', 'b'] }),
    );
    expect(serverFiltersKey({ levels: ['error'] })).not.toBe(
      serverFiltersKey({ namespaces: ['error'] }),
    );
  });
});

describe('reconnectDelay', () => {
  it('backs off exponentially up to 10s', () => {
    expect([0, 1, 2, 3, 4, 10].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 10000, 10000]);
  });
});

describe('paging walk-through', () => {
  it('initial load, SSE delivery, reconnect backfill, then older pages', async () => {
    // Initial load: newest page, merged with a log that streamed in meanwhile
    const initial = await fetchLogsPage(
      fakeFetch(pageBody(range(11, 20), { total: 25 })).fetchFn,
      buildNewerLogsParams('c', null, undefined),
    );

    let held = appendLogs(initial?.logs ?? [], [log(21)]).logs;
    expect(ids(held)).toEqual(ids(range(11, 21)));

    // SSE pushes an overlapping batch; only the new id is appended
    held = appendLogs(held, [log(21), log(22)]).logs;

    // Reconnect: backfill everything after the newest log held
    const lastId = held[held.length - 1].id;
    expect(
      planLogsFetch({
        isInitialLoad: false,
        initialLoadDone: true,
        lastLogId: lastId,
        fetchInFlight: false,
      }),
    ).toBe('incremental');
    const backfill = fakeFetch(pageBody([log(22), log(23)]));
    const gap = await fetchLogsPage(backfill.fetchFn, buildNewerLogsParams('c', lastId, undefined));
    expect(backfill.urls).toEqual(['/api/logs?channel=c&afterId=22']);
    held = appendLogs(held, gap?.logs ?? []).logs;
    expect(ids(held)).toEqual(ids(range(11, 23)));

    // Load older from the oldest id held until the server says there is no more
    const older = fakeFetch(pageBody(range(6, 11), { hasMore: false }));

    const page = await fetchLogsPage(
      older.fetchFn,
      buildOlderLogsParams('c', held[0].id, undefined),
    );

    expect(older.urls).toEqual(['/api/logs?channel=c&beforeId=11&limit=500']);
    held = prependOlderLogs(held, page?.logs ?? []);
    expect(ids(held)).toEqual(ids(range(6, 23)));
    expect(page?.hasMore).toBe(false);
  });
});
