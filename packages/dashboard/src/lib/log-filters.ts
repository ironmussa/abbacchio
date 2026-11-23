import type { JsonObject, LogEntry, TimeRange } from '../types';
import { TIME_RANGE_OPTIONS } from '../types';

interface ClientFilters {
  timeRange: TimeRange;
  searchQuery: string;
  useRegex: boolean;
  caseSensitive: boolean;
}

type DataStringifier = (data: JsonObject) => string;

/**
 * Predicate matching a log's message or data against the search, or null for an invalid regex (skip filtering)
 */
function searchPredicate(
  searchQuery: string,
  useRegex: boolean,
  caseSensitive: boolean,
  getDataString: DataStringifier,
): ((log: LogEntry) => boolean) | null {
  if (useRegex) {
    try {
      const regex = new RegExp(searchQuery, caseSensitive ? '' : 'i');

      return (log) => regex.test(log.msg) || regex.test(getDataString(log.data));
    } catch {
      return null;
    }
  }

  if (caseSensitive) {
    return (log) => log.msg.includes(searchQuery) || getDataString(log.data).includes(searchQuery);
  }

  const query = searchQuery.toLowerCase();

  return (log) =>
    log.msg.toLowerCase().includes(query) || getDataString(log.data).toLowerCase().includes(query);
}

/**
 * Apply the client-side filters (time range + search); level/namespace are filtered server-side
 */
export function filterLogs(
  allLogs: LogEntry[],
  { timeRange, searchQuery, useRegex, caseSensitive }: ClientFilters,
  getDataString: DataStringifier,
): LogEntry[] {
  let filtered = allLogs;

  const rangeMs = TIME_RANGE_OPTIONS[timeRange];

  if (rangeMs > 0) {
    const minTime = Date.now() - rangeMs;
    filtered = filtered.filter((log) => log.time >= minTime);
  }

  const matchesSearch = searchQuery
    ? searchPredicate(searchQuery, useRegex, caseSensitive, getDataString)
    : null;

  if (matchesSearch) {
    filtered = filtered.filter(matchesSearch);
  }

  return filtered;
}
