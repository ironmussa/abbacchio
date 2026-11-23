import type { LogEntry } from '../types';

const API_BASE = '/api';

/** Rows requested per "load older" page */
const OLDER_PAGE_SIZE = '500';

export interface ServerFilters {
  levels?: string[];
  namespaces?: string[];
}

/** A `GET /api/logs` response body, with the hook's defaults applied */
export interface LogsPage {
  logs: LogEntry[];
  /** Total rows on the server for the channel (initial load only) */
  total?: number;
  /** Whether rows older than this page remain (backward pagination only) */
  hasMore: boolean;
}

type FetchFn = (url: string) => Promise<Response>;

/** What a forward `fetchLogs` call should do */
export type LogsFetchMode = 'skip' | 'full' | 'incremental';

export interface LogsFetchGate {
  isInitialLoad: boolean;
  /** The initial load for the current channel has completed */
  initialLoadDone: boolean;
  /** Newest log id held, the `afterId` cursor */
  lastLogId: string | null;
  /** A full (no `afterId`) fetch is already running */
  fetchInFlight: boolean;
}

/** Add the active level/namespace filters to a `/logs` query. */
function setServerFilterParams(params: URLSearchParams, filters: ServerFilters | undefined): void {
  if (filters?.levels && filters.levels.length > 0) {
    params.set('levels', filters.levels.join(','));
  }

  if (filters?.namespaces && filters.namespaces.length > 0) {
    params.set('namespaces', filters.namespaces.join(','));
  }
}

/**
 * Decide whether a forward fetch runs, and whether it is a full page or an `afterId` backfill.
 * Polling/reconnect calls wait for the initial load so they never race it with a second full fetch.
 */
export function planLogsFetch(gate: LogsFetchGate): LogsFetchMode {
  if (!gate.isInitialLoad && !gate.initialLoadDone) return 'skip';

  if (gate.lastLogId) return 'incremental';

  return gate.fetchInFlight ? 'skip' : 'full';
}

/** Query for the newest page (no cursor) or for everything after `afterId`. */
export function buildNewerLogsParams(
  channel: string,
  afterId: string | null,
  filters: ServerFilters | undefined,
): URLSearchParams {
  const params = new URLSearchParams({ channel });

  if (afterId) {
    params.set('afterId', afterId);
  }

  setServerFilterParams(params, filters);

  return params;
}

/** Query for the page of logs before `beforeId`. */
export function buildOlderLogsParams(
  channel: string,
  beforeId: string,
  filters: ServerFilters | undefined,
): URLSearchParams {
  const params = new URLSearchParams({
    channel,
    beforeId,
    limit: OLDER_PAGE_SIZE,
  });

  setServerFilterParams(params, filters);

  return params;
}

/** GET `/api/logs`; null on a non-OK response. Network and JSON errors propagate. */
export async function fetchLogsPage(
  fetchFn: FetchFn,
  params: URLSearchParams,
): Promise<LogsPage | null> {
  const res = await fetchFn(`${API_BASE}/logs?${params}`);

  if (!res.ok) return null;
  const data = await res.json();

  return { logs: data.logs || [], total: data.total, hasMore: data.hasMore ?? false };
}

/** Prepend an older page, skipping ids already held; returns `prev` itself when nothing is new. */
export function prependOlderLogs(prev: LogEntry[], older: LogEntry[]): LogEntry[] {
  const existingIds = new Set(prev.map((l) => l.id));
  const unique = older.filter((l) => !existingIds.has(l.id));

  if (unique.length === 0) return prev;

  return [...unique, ...prev];
}

/** Client-side copy of the server's level/namespace filter, for logs pushed over SSE. */
export function matchesServerFilters(log: LogEntry, filters: ServerFilters | undefined): boolean {
  if (filters?.levels && filters.levels.length > 0 && !filters.levels.includes(log.levelLabel))
    return false;

  if (
    filters?.namespaces &&
    filters.namespaces.length > 0 &&
    log.namespace &&
    !filters.namespaces.includes(log.namespace)
  )
    return false;

  return true;
}

/** Stable key for the active filters; changes when the selection changes. Sorts the arrays in place. */
export function serverFiltersKey(filters: ServerFilters | undefined): string {
  if (!filters) return '';

  return [
    (filters.levels || []).sort().join(','),
    (filters.namespaces || []).sort().join(','),
  ].join('|');
}

/** SSE reconnect backoff after `attempts` failures: 1s, 2s, 4s, 8s, then 10s. */
export function reconnectDelay(attempts: number): number {
  return Math.min(1000 * Math.pow(2, attempts), 10000);
}
