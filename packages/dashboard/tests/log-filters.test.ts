import { describe, it, expect } from 'bun:test';

import { filterLogs } from '../src/lib/log-filters';
import type { JsonObject, LogEntry, TimeRange } from '../src/types';

const log = (id: number, msg: string, data: JsonObject = {}, time = Date.now()): LogEntry => ({
  id: String(id),
  level: 30,
  levelLabel: 'info',
  time,
  msg,
  channel: 'c',
  data,
});

const logs = [
  log(1, 'Server started', { port: 4000 }),
  log(2, 'request failed', { status: 500 }),
  log(3, 'old entry', {}, Date.now() - 60 * 60 * 1000),
];

const ids = (result: LogEntry[]) => result.map((l) => Number(l.id));
const stringify = (data: JsonObject) => JSON.stringify(data);

const run = (
  searchQuery: string,
  opts: { useRegex?: boolean; caseSensitive?: boolean; timeRange?: TimeRange } = {},
) =>
  ids(
    filterLogs(
      logs,
      {
        timeRange: opts.timeRange ?? 'all',
        searchQuery,
        useRegex: !!opts.useRegex,
        caseSensitive: !!opts.caseSensitive,
      },
      stringify,
    ),
  );

describe('filterLogs', () => {
  it('returns the same array when no filter applies', () => {
    expect(
      filterLogs(
        logs,
        { timeRange: 'all', searchQuery: '', useRegex: false, caseSensitive: false },
        stringify,
      ),
    ).toBe(logs);
  });

  it('drops logs older than the time range', () => {
    expect(run('', { timeRange: '5m' })).toEqual([1, 2]);
  });

  it('matches plain text in the message or the data, case-insensitively by default', () => {
    expect(run('SERVER')).toEqual([1]);
    expect(run('500')).toEqual([2]);
    expect(run('SERVER', { caseSensitive: true })).toEqual([]);
    expect(run('Server', { caseSensitive: true })).toEqual([1]);
  });

  it('matches regex queries and ignores an invalid regex', () => {
    expect(run('^(server|old)', { useRegex: true })).toEqual([1, 3]);
    expect(run('^server', { useRegex: true, caseSensitive: true })).toEqual([]);
    expect(run('(', { useRegex: true })).toEqual([1, 2, 3]);
  });
});
