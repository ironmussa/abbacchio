import type { SqlResult, SqlRow } from './store.js';

/** Rows a query without LIMIT returns at most. */
export const DEFAULT_SQL_ROWS = 10_000;

/** Response size cap (~10 MB), to protect memory and the event loop. */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Builds the answer of `executeSql`, cut where it would get too large to send. */
export function toSqlResult(columns: string[], rows: SqlRow[], startedAt: number): SqlResult {
  const executionTimeMs = Math.round((performance.now() - startedAt) * 100) / 100;
  let bytes = 0;

  const tooLarge = rows.findIndex((row) => {
    bytes += JSON.stringify(row).length;

    return bytes > MAX_RESPONSE_BYTES;
  });

  const kept = tooLarge === -1 ? rows : rows.slice(0, tooLarge);

  return {
    columns,
    rows: kept,
    rowCount: kept.length,
    executionTimeMs,
    truncated: tooLarge !== -1,
  };
}
