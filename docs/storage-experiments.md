# Storing 30 times more telemetry: SQLite, zstd blocks, DuckDB and Parquet

Notes and measurements for a post. Date: 23 December 2026.

**Question:** how can a local machine keep the most logs, metrics and traces, when query speed matters less but the data must stay accessible?

**Short answer:** the same database went from 964 MB in SQLite to 31 MB in Parquet with no rows lost, and SQL still queries it. DuckDB can also hold the recent data, without SQLite: it is slower at writing small batches and at finding single records, but at this rate that means milliseconds.

## Data and environment

- A copy of a real Abbacchio database, made with `VACUUM INTO` (no free pages): 963.8 MB.
- 2,001,004 metric points, 314,159 logs and 543,866 spans.
- AMD Ryzen AI 9 365, Linux, Bun 1.5.0, SQLite 3.54.1, `@duckdb/node-api` 2.0.1-r.2.
- MB = 1,000,000 bytes.

## 1. Where the space went

Measured with `dbstat`, adding to each table its indexes and its text search:

| Type    |      Rows |    Total | Bytes/row |
| ------- | --------: | -------: | --------: |
| Metrics | 2,001,004 | 469.9 MB |       235 |
| Logs    |   314,159 | 278.9 MB |       888 |
| Spans   |   543,866 | 213.8 MB |       393 |

- **Metrics were half of the file**, not logs.
- **44% was indexes and text search.** The FTS5 index of the logs alone took 111 MB, almost as much as the table itself (126 MB).
- **Some indexes were redundant.** `traces` had two identical indexes on `channel`, and `idx_traces_trace_id` repeated the prefix of the primary key. Removing one duplicate and that index would save about 34 MB, only 3.6%.
- **The row limit decided what was lost.** With 500,000 rows per channel, the four channels with the most metrics kept between 1 and 3 days. Logs reached the 7 days of the TTL.
- **Attributes repeat a lot.** One channel had 500,134 points and only 125 distinct sets of attributes.

## 2. Size by format

| Format                             |                  Size | Reduction | Can be queried directly? |
| ---------------------------------- | --------------------: | --------: | ------------------------ |
| Current SQLite                     |              963.8 MB |        1x | Yes                      |
| Whole SQLite file with `zstd -3`   |              146.6 MB |      6.6x | No                       |
| Native DuckDB                      |               77.3 MB |       12x | Yes                      |
| Parquet, one file per day and type |               34.1 MB |       28x | Yes, with DuckDB         |
| Parquet, one file per type         |               31.0 MB |       31x | Yes, with DuckDB         |
| Own columnar blocks, zstd 19       | ~29 MB (extrapolated) |      ~33x | No, needs custom code    |

Bytes per row:

| Type    | SQLite | Own blocks | Single Parquet | Daily Parquet |
| ------- | -----: | ---------: | -------------: | ------------: |
| Metrics |    235 |        2.4 |            3.4 |           4.3 |
| Logs    |    888 |       27.9 |           27.4 |          28.0 |
| Spans   |    393 |       28.1 |           28.9 |          30.7 |

**What saves space is storing by column**, not only compressing: zstd over the whole file gives 6.6x, and putting similar values together gives about 30x.

### Own blocks

Blocks of 5,000 or 20,000 rows per channel, one sequence per column: deltas for numbers, a dictionary for repeated text, binary for hexadecimal ids and JSON for the rest.

| Type    | 5,000 rows, zstd 3 | 5,000 rows, zstd 19 | 20,000 rows, zstd 19 |
| ------- | -----------------: | ------------------: | -------------------: |
| Metrics |                2.9 |                 2.4 |                  2.0 |
| Logs    |               32.0 |                27.9 |                 27.0 |
| Spans   |               29.7 |                28.1 |                 27.9 |

Every sampled column was recovered identical. A higher zstd level or a larger block helps little.

**Random ids are the limit.** In the logs, `id` took about 16 of the 28 bytes. In the spans, `trace_id` and `span_id` took about 21 of 28. An id that grows with time should compress much better (not measured).

**Why it was discarded:** it saves almost the same as Parquet, but only Abbacchio could read it.

### Parquet

```sql
COPY (SELECT * FROM metrics ORDER BY channel, name, time_unix_nano)
TO 'metrics.parquet'
(FORMAT parquet, COMPRESSION zstd, COMPRESSION_LEVEL 19,
 PARQUET_VERSION v2, ROW_GROUP_SIZE 100000);
```

Logs sorted by `channel, time`; spans by `channel, start_time_ms`. `EXCEPT ALL` between the source and the single files found **0 rows lost**. Writing and verifying took 3.2 s (metrics), 3.6 s (logs) and 6.0 s (spans).

## 3. Query speed

Median of 5 runs, with the data already cached. DuckDB read Parquet with 4 threads.

| Query                                     |   SQLite | DuckDB + Parquet | Winner         |
| ----------------------------------------- | -------: | ---------------: | -------------- |
| Count and mean of every metric (2 M rows) | 1,032 ms |          10.3 ms | Parquet, ~100x |
| Mean of one metric                        |  33.0 ms |           2.6 ms | Parquet, ~13x  |
| Trace by id                               |  <0.1 ms |           7.6 ms | SQLite         |
| Last 100 logs of a channel                |   0.1 ms |          12.4 ms | SQLite         |

Searching text and returning the 50 most recent logs (FTS5 in SQLite; `ILIKE` in Parquet, with 2 threads and 256 MB):

| Word      | Matches in FTS5 | SQLite FTS5 | Parquet, no index |
| --------- | --------------: | ----------: | ----------------: |
| `timeout` |             203 |      0.1 ms |           64.6 ms |
| `error`   |          18,898 |      9.2 ms |           63.2 ms |
| `http`    |         116,611 |     45.6 ms |           58.3 ms |

- **SQLite wins when looking for something specific; Parquet, when summarizing many rows.**
- **FTS5 gets expensive with common words**, because it sorts every match. Parquet nearly always takes the same.
- **They do not search exactly alike.** FTS5 matches the beginning of words; `ILIKE` matches anywhere. With `timeout`, 203 against 216 results.

## 4. Writes and processes

**20,000 metrics in 200 writes of 100 rows:** SQLite took 24 ms (a table without indexes, WAL, `synchronous=NORMAL`) and DuckDB 395 ms (one appender per write), about 16 times more. **In practice it does not matter here:** that is about 2 ms per write, and this database receives about 15 rows per second.

**DuckDB locks its file.** While one process had it open for writing, another could not open it even read-only (`Conflicting lock is held`). Whoever wants to read the data from outside, such as Abbacchio's MCP server, must ask the server for it.

**Mixing both engines complicates things.** Bun carries one copy of SQLite and DuckDB's extension carries another. SQLite [documents](https://www.sqlite.org/howtocorrupt.html) that opening the same database with two copies in one process can cancel the locks and corrupt the file. We did not try to reproduce it.

### DuckDB without SQLite

One day of data (1.22 M metrics, 45,000 logs, 78,000 spans) in a DuckDB file, with the history in Parquet. Limit of 256 MB and 2 threads.

| Test                                      |             Result (median) |
| ----------------------------------------- | --------------------------: |
| Size of the day in DuckDB                 | 24.1 MB (~357 MB in SQLite) |
| Write 100 metrics                         |         1.8 ms (p99 4.9 ms) |
| The same, with queries at the same time   |         1.8 ms (p99 6.3 ms) |
| Last 100 logs of a channel                |                      3.9 ms |
| Trace by id                               |                      1.9 ms |
| Search text in a day of logs, no index    |                      8.4 ms |
| Summary of every metric of the day        |                      7.8 ms |
| Last 100 logs, joining DuckDB and Parquet |                     13.9 ms |
| Trace by id, joining DuckDB and Parquet   |                     11.0 ms |
| Archive the day of metrics to Parquet     |                       3.0 s |

- **Archiving is atomic and simple:** registering the file and deleting the rows fits in one DuckDB transaction. No row was lost.
- **Space is reused, but the file does not shrink.** It stayed at 24.7 MB after deleting the metrics, and also after loading them again.
- **It survives a `kill -9`:** 138,500 rows were confirmed and 138,600 recovered; the last batch had been saved but not yet confirmed. This does not simulate a power cut.
- **Server pauses:** writing every 100 ms, the p99 was 2.7 ms, with a single unexplained pause of 378 ms. Reading 10,000 logs reached 45 ms. Archiving in the background did not exceed 5 ms.
- **Memory of the test process:** 203 MB.

## 5. The cost of DuckDB

| Item                                                                     | Measure |
| ------------------------------------------------------------------------ | ------: |
| Native binary (Linux x64)                                                |   93 MB |
| Extension to read SQLite, downloaded apart (only when mixing them)       | 53.7 MB |
| Memory of an empty Bun process                                           |   13 MB |
| Process with DuckDB (256 MB limit, 2 threads), one summary               |  102 MB |
| The same process after 15 text searches                                  |  182 MB |
| Time from the start of the process to the end of the summary             |   80 ms |
| The same, loading the extension and counting SQLite + Parquet (4 M rows) |  273 ms |

## 6. How much history fits

From the observed rate: ~1.22 M metrics, 45,000 logs and 78,000 spans per day.

|                | Per day | Per year | With 20 GB |
| -------------- | ------: | -------: | ---------: |
| Current SQLite | ~357 MB |  ~130 GB |   ~56 days |
| Daily Parquet  |   ~9 MB |  ~3.2 GB |   ~6 years |

These are projections. The daily gain (~40x) is larger than that of the whole database (28x) because many more metrics arrive, and they compress best.

## Conclusions

1. **Measure before optimizing.** It looked like a problem of logs and it was the metrics.
2. **Changing the layout of the data matters more than choosing the compressor.**
3. **An own format was not worth it.** It saved ~2 MB more on this database, at the price of losing access from other tools.
4. **A relative difference can mislead.** "16 times slower" was 2 ms per write. What matters is whether the real load notices.
5. **Fewer parts usually win.** DuckDB + Parquet avoids keeping two engines in sync. SQLite is still the option without dependencies and the best one for looking up single records.

## Limits of these tests

- One database, one machine and about 7 days of data. Other data will compress differently.
- The own blocks were measured on samples: about 1/6 of the metrics, 1/3 of the logs and 1/4 of the spans. They were not sorted by metric name, and Parquet was.
- Queries ran with a warm cache and over one file per type, with no other writes at the same time. A year of daily files was not measured.
- The write test used a simplified table, not Abbacchio's full schema.
- The rows were checked in the single Parquet files, not in the daily ones.
