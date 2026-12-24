import type { Occurrences } from './store.js';

/** One row per name; `hits` is a comma-separated list of buckets. */
export interface OccurrenceRow {
  source: 'span' | 'metric';
  name: string;
  total: number;
  hits: string;
  active: number;
}

/**
 * The query both engines run. `divide` is their integer division. Parameters:
 * channel, since and until in milliseconds, then the same in nanoseconds.
 */
export function occurrencesSql(
  tables: { traces: string; metrics: string },
  divide: '/' | '//',
  bucketMs: number,
  buckets: number[],
): string {
  const length = Math.trunc(bucketMs);
  const wanted = buckets.map((bucket) => Math.trunc(bucket)).join(',') || 'NULL';

  return `WITH seen AS (
      SELECT DISTINCT 'span' AS source, name, start_time_ms ${divide} ${length} AS bucket
      FROM ${tables.traces} WHERE channel = ? AND start_time_ms BETWEEN ? AND ?
      UNION ALL
      SELECT DISTINCT 'metric' AS source, name, time_unix_nano ${divide} ${length * 1_000_000} AS bucket
      FROM ${tables.metrics} WHERE channel = ? AND time_unix_nano BETWEEN ? AND ?
    )
    SELECT source, name, COUNT(*) AS total,
           group_concat(CASE WHEN bucket IN (${wanted}) THEN CAST(bucket AS VARCHAR) END, ',') AS hits,
           (SELECT COUNT(DISTINCT bucket) FROM seen) AS active
    FROM seen GROUP BY source, name
    HAVING COUNT(CASE WHEN bucket IN (${wanted}) THEN 1 END) > 0
    ORDER BY source, name`;
}

export function toOccurrences(rows: OccurrenceRow[]): Occurrences {
  return {
    active: rows[0]?.active ?? 0,
    names: rows.map(({ source, name, total, hits }) => ({
      name,
      source,
      total,
      hits: hits
        .split(',')
        .map(Number)
        .sort((a, b) => a - b),
    })),
  };
}
