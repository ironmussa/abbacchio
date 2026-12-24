---
name: abbacchio-query
description: Query the logs, traces and metrics stored in Abbacchio to answer what an app did. Use when asked to "check the logs", "query logs", "what happened", "show the errors", "how long does X take", "follow this trace", "look at the metrics", or to investigate a run of any app that sends telemetry to Abbacchio. Read-only. To fix what the data shows, use improve-from-telemetry.
---

# Abbacchio query

Abbacchio stores the logs, spans and metrics an app sent to it in SQLite. This
skill reads them. It works for any project that sends telemetry to Abbacchio
and never changes code: when the answer should end in a fix, continue with the
`improve-from-telemetry` skill.

## 1. Check the server and what it holds

The paths below are relative to this skill's directory (`sql.ts` sits next to
this file).

```bash
bun sql.ts "SELECT channel, COUNT(*) AS logs, datetime(MAX(time)/1000,'unixepoch') AS last FROM logs GROUP BY channel"
```

- The server is `http://localhost:4000` unless `ABBACCHIO_URL` says otherwise.
- If it is not reachable, say so and stop. Ask the user to start it
  (`bunx @abbacchio/api`). Do not answer from memory or from old files.
- A `channel` is one source (one app, or one side of an app). Find the right
  one first: most questions are about one channel.
- An empty window is not a healthy app. Check `last` before saying "no errors".

## 2. Ask

`sql.ts` runs one query and prints a table. Add `--json` for full, untruncated
values (cells are cut at 160 characters in the table).

```bash
bun sql.ts "SELECT ..."          # table
bun sql.ts --json "SELECT ..."   # rows as JSON
bun sql.ts --schema              # the columns of each table, read from the server
```

It calls `POST /api/sql` with `{"sql": "..."}`. The rules of that endpoint:

- One `SELECT` or `WITH` statement. `PRAGMA` and `sqlite_master` are rejected.
- A `LIMIT 10000` is added when the query has none. Always write your own.
- It is disabled when the server runs with `NODE_ENV=production`, unless
  `ENABLE_SQL_ENDPOINT=true`.

Other ways in:

| Way  | What                                                                                                                                                                                                                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP  | `what_changed` (what is new or worse; start here), `query_sql`, `search_logs`, `analyze_error`, `get_trace`, `search_spans`, `list_metrics`, `get_metric_data`, `get_channels`, `list_versions`, `compare_runs`. Use them when the Abbacchio MCP server (`@abbacchio/mcp`) is connected. |
| REST | `GET /api/logs?channel=&limit=&levels=&namespaces=&search=&beforeId=`, `GET /api/traces?channel=`, `GET /api/metrics?channel=`, `GET /api/channels`, `GET /api/stats`, `GET /api/versions`, `GET /api/compare`.                                                                          |

When calling REST by hand, use `bun -e` with `fetch`. Some shell hooks cut the
output of `curl`, which breaks the JSON without an error.

## Schema

Run `bun sql.ts --schema` when a column is missing: the server may be older or
newer than this file.

**`logs`**

| Column                                     | Meaning                                                          |
| ------------------------------------------ | ---------------------------------------------------------------- |
| `id`                                       | Time-ordered id. Sorting by `id` sorts by arrival                |
| `level`, `level_label`                     | 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal         |
| `time`                                     | Epoch milliseconds                                               |
| `msg`                                      | The message                                                      |
| `namespace`                                | The component that logged it. Each project defines its own       |
| `channel`                                  | The source                                                       |
| `data`                                     | JSON with everything else the logger attached (ids, `err`, etc.) |
| `trace_id`, `span_id`                      | The span the log was written in, when there was one              |
| `source`, `instance_id`, `source_verified` | Which process sent it                                            |

`logs_fts` is a full-text index over `msg` and `data`.

**`traces`** (one row per span)

| Column                          | Meaning                                              |
| ------------------------------- | ---------------------------------------------------- |
| `trace_id`, `span_id`           | Identity                                             |
| `parent_span_id`                | Null on a root span                                  |
| `name`                          | The span name                                        |
| `start_time_ms`, `end_time_ms`  | Epoch milliseconds                                   |
| `duration_ms`                   | Exact duration. Null on rows written by old versions |
| `channel`                       | The source                                           |
| `attributes`                    | JSON                                                 |
| `status_code`, `status_message` | 0 unset, 1 ok, 2 error                               |

Use `COALESCE(duration_ms, end_time_ms - start_time_ms)` for a duration.

**`metrics`** (one row per data point)

| Column                                      | Meaning                     |
| ------------------------------------------- | --------------------------- |
| `name`, `description`, `unit`               | The metric                  |
| `type`                                      | `Sum`, `Gauge`, `Histogram` |
| `channel`                                   | The source                  |
| `time_unix_nano`                            | Epoch **nanoseconds**       |
| `value`                                     | The point                   |
| `attributes`                                | JSON                        |
| `count`, `bucket_counts`, `explicit_bounds` | Histograms only             |

## Recipes

Time filters: logs and spans use milliseconds, metrics use nanoseconds.

```sql
-- last hour
time           >= (unixepoch() - 3600) * 1000        -- logs
start_time_ms  >= (unixepoch() - 3600) * 1000        -- traces
time_unix_nano >= (unixepoch() - 3600) * 1000000000  -- metrics
```

### Logs

Recent errors:

```sql
SELECT datetime(time/1000,'unixepoch') AS at, channel, namespace, msg, data
FROM logs WHERE level >= 50 ORDER BY time DESC LIMIT 50;
```

Errors grouped by message:

```sql
SELECT namespace, msg, COUNT(*) AS n,
       datetime(MIN(time)/1000,'unixepoch') AS first, datetime(MAX(time)/1000,'unixepoch') AS last
FROM logs WHERE level >= 50 AND time >= (unixepoch() - 3600) * 1000
GROUP BY namespace, msg ORDER BY n DESC LIMIT 20;
```

Volume by channel and level:

```sql
SELECT channel, level_label, COUNT(*) AS n FROM logs
WHERE time >= (unixepoch() - 3600) * 1000
GROUP BY channel, level_label ORDER BY n DESC;
```

Which namespaces exist (do this before filtering by one):

```sql
SELECT channel, namespace, COUNT(*) AS n FROM logs GROUP BY channel, namespace ORDER BY n DESC LIMIT 50;
```

Full-text search (faster than `LIKE`, only with the SQLite storage):

```sql
SELECT datetime(l.time/1000,'unixepoch') AS at, l.level_label, l.msg, l.data
FROM logs_fts f JOIN logs l ON l.rowid = f.rowid
WHERE logs_fts MATCH 'timeout' ORDER BY l.time DESC LIMIT 50;
```

With the `duckdb-parquet` storage there is no `logs_fts`:

```sql
SELECT datetime(time/1000,'unixepoch') AS at, level_label, msg, data
FROM logs WHERE msg ILIKE '%timeout%' OR data ILIKE '%timeout%' ORDER BY time DESC LIMIT 50;
```

Everything about one id (a request, a user, a job) kept in `data`:

```sql
SELECT datetime(time/1000,'unixepoch') AS at, level_label, namespace, msg
FROM logs WHERE json_extract(data, '$.requestId') = '<id>' ORDER BY time;
```

When the key is unknown, `data LIKE '%<id>%'` finds it; it is slower.

A field out of `data`, such as a stack:

```sql
SELECT msg, json_extract(data, '$.err.stack') AS stack FROM logs WHERE level >= 50 ORDER BY time DESC LIMIT 5;
```

The key depends on the logger: try `$.err`, `$.error`, `$.stack`.

### Traces

Follow one trace, spans and logs together:

```sql
SELECT name, COALESCE(duration_ms, end_time_ms - start_time_ms) AS ms, status_code, status_message, span_id, parent_span_id
FROM traces WHERE trace_id = '<trace-id>' ORDER BY start_time_ms;
```

```sql
SELECT datetime(time/1000,'unixepoch') AS at, level_label, namespace, msg, data
FROM logs WHERE trace_id = '<trace-id>' ORDER BY time;
```

How long a span takes:

```sql
SELECT name, COUNT(*) AS n,
       ROUND(AVG(COALESCE(duration_ms, end_time_ms - start_time_ms)), 1) AS avg_ms,
       MAX(COALESCE(duration_ms, end_time_ms - start_time_ms)) AS max_ms,
       ROUND(SUM(COALESCE(duration_ms, end_time_ms - start_time_ms))) AS total_ms,
       SUM(status_code = 2) AS errors
FROM traces WHERE start_time_ms >= (unixepoch() - 3600) * 1000
GROUP BY name ORDER BY total_ms DESC LIMIT 20;
```

SQLite has no percentile function. For the p95 of one span:

```sql
WITH d AS (
  SELECT COALESCE(duration_ms, end_time_ms - start_time_ms) AS ms FROM traces
  WHERE name = '<span-name>' AND start_time_ms >= (unixepoch() - 3600) * 1000
)
SELECT ms AS p95_ms FROM d ORDER BY ms LIMIT 1 OFFSET (SELECT CAST(COUNT(*) * 0.95 AS INT) FROM d);
```

The slowest runs of a span, with what made each one different:

```sql
SELECT datetime(start_time_ms/1000,'unixepoch') AS at, COALESCE(duration_ms, end_time_ms - start_time_ms) AS ms, trace_id, attributes
FROM traces WHERE name = '<span-name>' ORDER BY ms DESC LIMIT 10;
```

Failed spans:

```sql
SELECT name, status_message, COUNT(*) AS n FROM traces
WHERE status_code = 2 AND start_time_ms >= (unixepoch() - 3600) * 1000
GROUP BY name, status_message ORDER BY n DESC LIMIT 20;
```

A parent with many children of the same name (an N+1):

```sql
SELECT p.name AS parent, c.name AS child, COUNT(*) AS children, c.trace_id
FROM traces c JOIN traces p ON p.trace_id = c.trace_id AND p.span_id = c.parent_span_id
WHERE c.start_time_ms >= (unixepoch() - 3600) * 1000
GROUP BY c.trace_id, p.span_id, c.name HAVING children >= 10
ORDER BY children DESC LIMIT 20;
```

### Metrics

Which metrics exist:

```sql
SELECT channel, name, type, unit, COUNT(*) AS points FROM metrics GROUP BY channel, name ORDER BY points DESC LIMIT 50;
```

One metric over time:

```sql
SELECT datetime(time_unix_nano/1000000000,'unixepoch') AS at, value, attributes
FROM metrics WHERE name = '<metric>' AND time_unix_nano >= (unixepoch() - 3600) * 1000000000
ORDER BY time_unix_nano;
```

Its range per attribute value:

```sql
SELECT json_extract(attributes, '$.<key>') AS k, COUNT(*) AS n, MIN(value) AS low, ROUND(AVG(value), 2) AS avg, MAX(value) AS high
FROM metrics WHERE name = '<metric>' GROUP BY k ORDER BY n DESC LIMIT 20;
```

### Two versions or two runs

`GET /api/versions` lists the `service.version` values seen per channel. It is
empty when the app does not send that attribute: compare by time range or by
channel instead.

```bash
bun -e "const q = new URLSearchParams({source:'span', name:'<span-name>', baselineVersion:'<before>', candidateVersion:'<after>'}); const r = await fetch((process.env.ABBACCHIO_URL||'http://localhost:4000') + '/api/compare?' + q); console.log(JSON.stringify(await r.json(), null, 2))"
```

- `source` is `span` (durations) or `metric` (data points). `name` is exact.
- Each run is chosen with `baselineVersion` / `candidateVersion`,
  `baselineSince` + `baselineUntil` / `candidateSince` + `candidateUntil`
  (epoch ms), or `baselineChannel` / `candidateChannel`.
- Optional: `threshold` (percent, default 10), `direction` (`lower` or
  `higher` is better), `minSamples` (default 5).
- The verdict is `regression`, `improvement`, `no_change` or
  `insufficient_data`. Report it as given, with the sample counts.

## Pitfalls

- A JSON key with a dot needs a quoted path:
  `json_extract(attributes, '$."service.version"')`. Without the quotes SQLite
  reads a nested path and returns null.
- A server with the `duckdb-parquet` storage speaks DuckDB's SQL. These recipes
  work in both, except full-text search. Differences to know: `LIKE` minds the
  case (`ILIKE` does not), `/` does not round (`//` does), a column that is
  neither grouped nor aggregated is an error (`ANY_VALUE(x)`), and `datetime`
  takes no third argument.
- `data` and `attributes` are JSON text. Compare with `json_extract`, not `=`.
- Times are UTC. `datetime(x/1000,'unixepoch','localtime')` gives local time.
- Namespaces, channels and the keys inside `data` belong to each project.
  Discover them with a `GROUP BY` instead of assuming.

## How to answer

- Say which window and channel the answer covers, and how many rows it rests on.
- Quote the evidence: the message, the count, the times, the trace id.
- Say what the data cannot show (no spans for that path, nothing in the
  window) instead of filling the gap.

## Project notes

A project can keep its own skill with what only applies to it: its channels,
its namespaces and its runbooks. Read it too when the telemetry comes from
that project. funny has one: `query-logs`.
