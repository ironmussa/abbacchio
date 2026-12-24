/** The three tables, as DuckDB keeps them and as Parquet archives them. */

export const KINDS = ['logs', 'metrics', 'traces'] as const;

export type Kind = (typeof KINDS)[number];

type ColumnType = 'BIGINT' | 'INTEGER' | 'DOUBLE' | 'BOOLEAN' | 'VARCHAR';

interface TableSpec {
  /** In the order rows are appended. `seq` is the order of arrival. */
  columns: ReadonlyArray<readonly [name: string, type: ColumnType]>;
  /** Time of the row in epoch ms. */
  timeMs: string;
  /** Archive order: similar rows side by side are what makes the files small. */
  archiveOrder: string;
}

export const TABLES: Record<Kind, TableSpec> = {
  logs: {
    columns: [
      ['seq', 'BIGINT'],
      ['id', 'VARCHAR'],
      ['level', 'INTEGER'],
      ['level_label', 'VARCHAR'],
      ['time', 'BIGINT'],
      ['msg', 'VARCHAR'],
      ['namespace', 'VARCHAR'],
      ['channel', 'VARCHAR'],
      ['data', 'VARCHAR'],
      ['trace_id', 'VARCHAR'],
      ['span_id', 'VARCHAR'],
      ['source', 'VARCHAR'],
      ['instance_id', 'VARCHAR'],
      ['source_verified', 'BOOLEAN'],
    ],
    timeMs: 'time',
    archiveOrder: 'channel, time, seq',
  },
  metrics: {
    columns: [
      ['seq', 'BIGINT'],
      ['name', 'VARCHAR'],
      ['description', 'VARCHAR'],
      ['unit', 'VARCHAR'],
      ['type', 'VARCHAR'],
      ['channel', 'VARCHAR'],
      ['time_unix_nano', 'BIGINT'],
      ['value', 'DOUBLE'],
      ['attributes', 'VARCHAR'],
      ['count', 'BIGINT'],
      ['bucket_counts', 'VARCHAR'],
      ['explicit_bounds', 'VARCHAR'],
    ],
    timeMs: '(time_unix_nano // 1000000)',
    archiveOrder: 'channel, name, time_unix_nano, seq',
  },
  traces: {
    columns: [
      ['seq', 'BIGINT'],
      ['trace_id', 'VARCHAR'],
      ['span_id', 'VARCHAR'],
      ['parent_span_id', 'VARCHAR'],
      ['name', 'VARCHAR'],
      ['start_time_ms', 'BIGINT'],
      ['end_time_ms', 'BIGINT'],
      ['duration_ms', 'DOUBLE'],
      ['channel', 'VARCHAR'],
      ['attributes', 'VARCHAR'],
      ['status_code', 'INTEGER'],
      ['status_message', 'VARCHAR'],
    ],
    timeMs: 'start_time_ms',
    archiveOrder: 'channel, start_time_ms, seq',
  },
};

const columnList = (kind: Kind) =>
  TABLES[kind].columns.map(([name, type]) => `"${name}" ${type}`).join(', ');

export const SCHEMA_SQL = [
  'CREATE SCHEMA IF NOT EXISTS hot',
  ...KINDS.map((kind) => `CREATE TABLE IF NOT EXISTS hot.${kind} (${columnList(kind)})`),
  // A file is read only while it is listed here and not deleted.
  `CREATE TABLE IF NOT EXISTS hot.archive_files (
    path VARCHAR PRIMARY KEY, kind VARCHAR NOT NULL, day INTEGER NOT NULL,
    row_count BIGINT NOT NULL, bytes BIGINT NOT NULL,
    min_time BIGINT NOT NULL, max_time BIGINT NOT NULL,
    max_seq BIGINT NOT NULL, deleted BOOLEAN NOT NULL DEFAULT false
  )`,
  // What the SQLite engine's queries use and DuckDB lacks or answers differently.
  `CREATE OR REPLACE MACRO datetime(seconds, modifier) AS
    strftime(make_timestamp(CAST(seconds * 1000000 AS BIGINT)), '%Y-%m-%d %H:%M:%S')`,
  'CREATE OR REPLACE MACRO unixepoch() AS CAST(epoch(now()) AS BIGINT)',
  'CREATE OR REPLACE MACRO json_extract(doc, path) AS json_extract_string(doc, path)',
];

/** Rows staged on the writer connection, to be matched against the ones stored. */
export const STAGING_SQL = (['logs', 'traces'] as const).map(
  (kind) => `CREATE TEMP TABLE staged_${kind} (${columnList(kind)})`,
);

export const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
