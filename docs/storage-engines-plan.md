# Plan: interchangeable storage engines

Status: implemented (phases 1 to 4). Left from phase 0: testing macOS and Windows, and explaining the 378 ms pause. How to use it: [configuration.md](configuration.md#duckdb--parquet). The current interface is in `packages/api/src/storage/store.ts`. The measurements are in [storage-experiments.md](storage-experiments.md).

## Goal

Choose the storage with one variable, without the routes, the dashboard or the MCP server knowing which one is in use:

| `ABBACCHIO_STORAGE` | Recent data   | History                         | For whom                        |
| ------------------- | ------------- | ------------------------------- | ------------------------------- |
| `sqlite` (default)  | SQLite        | SQLite, with the current limits | No dependencies, indexed search |
| `duckdb-parquet`    | DuckDB, ~24 h | Daily Parquet                   | Keeping months or years         |

**The engines are not mixed.** `duckdb-parquet` does not use SQLite. One engine means one SQL dialect, archiving in a transaction, and neither a 54 MB extension nor the risk of opening the database with two copies of SQLite. In exchange, single-record reads go from under 1 ms to between 2 and 14 ms, and there is no text index.

## Situation before the change

- The routes, `bench.ts` and the monitor use `getDatabase()`, which returns the concrete class `LogDatabase` (1,498 lines in `database.ts`).
- Every read is synchronous. DuckDB is asynchronous, so **the interface has to be too**.
- The MCP server opens `logs.db` directly and has its own SQL queries.
- `CompareDataSource` is already a small interface of this kind.

## Interface

```ts
interface TelemetryStore {
  readonly capabilities: { sqlDialect: 'sqlite' | 'duckdb'; fullTextIndex: boolean };

  // Writes: only queue, as today.
  insertLogs(entries: LogEntry[]): void;
  insertMetrics(points: MetricDataPoint[]): void;
  insertSpans(spans: TraceSpan[]): void;
  flush(): Promise<void>;

  // Reads
  queryLogs(opts: QueryOpts): Promise<QueryResult>;
  logsAfter(id: string, filter: LogFilter): Promise<LogEntry[]>;
  logsBefore(id: string, filter: LogFilter): Promise<LogPage>;
  counts(channel?: string): Promise<LogCounts>;
  channels(): Promise<string[]>;
  queryTraces(opts: TraceQueryOpts): Promise<TraceQueryResult>;
  spanSamples(name: string, run: RunSelector): Promise<SampleSet<SpanSample>>;
  metricSamples(name: string, run: RunSelector): Promise<SampleSet<MetricSample>>;
  metricPointsSince(
    channel: string,
    prefix: string,
    sinceMs: number,
  ): Promise<SampleSet<MetricPoint>>;
  spanNames(run: RunSelector): Promise<string[]>;
  versions(channel?: string): Promise<VersionInfo[]>;
  executeSql(sql: string): Promise<SqlResult>;

  // Maintenance
  clear(channel?: string): Promise<void>;
  deleteChannel(channel: string): Promise<void>;
  close(): Promise<void>;
}
```

The interface speaks of operations, not of SQL. A new engine implements these methods and passes the same tests.

```
packages/api/src/storage/
├── store.ts             interface and types
├── index.ts             chooses the engine
├── sqlite/              the current LogDatabase
└── duckdb-parquet/
    ├── store.ts         writes and queries
    ├── views.ts         views that join DuckDB and Parquet
    └── archiver.ts      DuckDB → Parquet
```

## Design of `duckdb-parquet`

```
~/.abbacchio/
├── telemetry.duckdb                  ← last 24 h + register of files
└── archive/
    ├── metrics/2026-12-22/part-1.parquet
    ├── logs/2026-12-22/part-1.parquet
    └── traces/2026-12-22/part-1.parquet
```

### Writes

The current queue stays and is emptied every 100 ms with an appender. One connection writes and another reads. Rows carry their own growing `seq`, which replaces `rowid` in pagination.

### Queries

The views `logs`, `metrics` and `traces` join the recent table with the registered Parquet files. Both the interface and free SQL use them, so the whole history is queried in the same way. For frequent cases, such as the latest logs, only the recent table is read first.

### Safe archiving

1. Write `part-N.parquet.tmp` with the rows older than 24 h.
2. Read it back and compare rows and content with the source.
3. Sync to disk and rename.
4. In **one transaction**: register the file in `archive_files` and delete those rows.

`archive_files` keeps the path, time ranges, last `seq`, rows and size. Only registered files are read: a crash halfway leaves at most an orphan file, which nobody reads, without losing or duplicating rows.

### Cases to solve

| Case                                       | Proposal                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| Data that arrives late for an archived day | It waits in DuckDB; with 5,000 rows, another `part-N`                              |
| A span sent again after being archived     | **Not solved:** both versions remain                                               |
| Deleting a channel                         | Its files are rewritten and registered in a single transaction                     |
| The `SQLITE_MAX_*` limits                  | They do not apply to this engine; the disk limit rules                             |
| DuckDB is missing                          | A clear error at startup; never fall back to `sqlite` in silence                   |
| Bringing the data of `logs.db`             | `abbacchio storage import`, reading with `bun:sqlite`; the original is not touched |

### Retention

`ABBACCHIO_ARCHIVE_MAX_BYTES` (for example, 20 GB): above it, the oldest days are deleted. A time limit would be optional.

### Installation

`@duckdb/node-api` as an optional dependency, loaded only with this engine and left out of the bundle.

## Compatibility

- **SQL:** `duckdb-parquet` uses DuckDB's dialect. `datetime(x, 'unixepoch')` and `logs_fts MATCH` need another form. `capabilities.sqlDialect` lets the dashboard and the skills show the right examples.
- **Security of `/api/sql`:** the current list of forbidden words is not enough. DuckDB can read files with `read_csv` or `read_parquet`, so access must be limited to the data directory and the configuration locked.
- **MCP:** with this engine it must ask the server over HTTP, because DuckDB locks the file. Without the server running there is no access to the recent data, and the MCP server must say so. With `sqlite` it stays as today.
- **Text search:** without an index, with `ILIKE`. In the tests it took 8 ms over a day and about 60 ms over a week. It finds text anywhere, not only at the beginning of a word.
- **`api-rs`:** out of scope; it only works with `sqlite`.

## Phases

Each one is a PR that can be merged on its own.

| Phase                 | Work                                                                                                                                 | Done when                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| **0. Technical test** | Linux, macOS and Windows; origin of the 378 ms pause and whether a Worker helps; crash while archiving; file access blocked from SQL | The design is confirmed or changed                      |
| **1. Adapter**        | Asynchronous interface, `SqliteStore` and common tests for any engine                                                                | Same behavior and `abbacchio bench` with no regressions |
| **2. DuckDB**         | Writing and reading logs, metrics and spans, still without archiving                                                                 | It passes the common tests                              |
| **3. Parquet**        | Archiver, `archive_files`, joined views, disk limit                                                                                  | Interrupting any step neither loses nor duplicates rows |
| **4. Daily use**      | Import from SQLite, MCP over HTTP, skills, dashboard and docs                                                                        | It can be turned on by following only the documentation |

Phase 1 is useful even if DuckDB is never added.

## Pending decisions

1. **How long does data stay in DuckDB before archiving?** 24 h is proposed (~24 MB at the measured rate).
2. **Which default disk limit?** 20 GB is proposed, about 6 years at the measured rate.
3. **Should `duckdb-parquet` ever be the default?** Not for now: it adds 93 MB to the installation.
