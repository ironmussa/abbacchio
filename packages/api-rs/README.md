# abbacchio-api-rs

Experimental Rust server for Abbacchio, built to find out how fast log
ingestion can go. It lives next to `packages/api` (Bun) and does not replace it.

It serves the whole HTTP contract of the Bun server over the same SQLite schema:

- `POST /api/logs`, `POST /v1/logs`, `POST /v1/metrics`, `POST /v1/traces` (OTLP/HTTP JSON)
- `GET /api/logs` (`channel`, `levels`, `namespaces`, `search`, `limit`, `afterId`, `beforeId`)
- `GET /api/logs/counts`, `DELETE /api/logs`
- `GET /api/channels`, `DELETE /api/channels`, `GET /api/stats`
- `GET /api/metrics`, `GET /api/traces`, `POST /api/sql`
- `GET /api/stream` (SSE), `GET /health`
- the dashboard build at `/` in production, and a landing page otherwise

It also carries the same guards: per-client rate limit, payload, batch and
per-log size limits, optional API key, CORS and the security headers.

## Run

```bash
# The repo sits on NTFS; build on a Linux filesystem.
export CARGO_TARGET_DIR=~/.cache/abbacchio-api-rs-target

cargo run --release --bin abbacchio-ingest      # PORT=4000 by default
cargo test
```

With the server on port 4000, `bun run dev:dashboard` works against it
unchanged. In production (`NODE_ENV=production`) it serves
`packages/dashboard/dist` itself, once `bun run build` has created it.

It loads `.env` from the working directory and reads the same variables as the
Bun server:

- server: `PORT`, `NODE_ENV`, `API_KEY`, `ALLOW_ANON`, `CORS_ORIGIN`, `TRUST_PROXY`,
  `ENABLE_SQL_ENDPOINT`, `LOG_OTLP_INGEST`
- storage: `SQLITE_PATH`, `SQLITE_MAX_LOGS`, `SQLITE_TTL_MS`, `SQLITE_CACHE_SIZE`,
  `SQLITE_MMAP_SIZE`, `SQLITE_EPHEMERAL`
- limits: `ENABLE_RATE_LIMIT`, `RATE_LIMIT_WINDOW`, `RATE_LIMIT_MAX`,
  `RATE_LIMIT_MAX_BUCKETS`, `MAX_PAYLOAD_SIZE`, `MAX_BATCH_SIZE`,
  `MAX_SINGLE_LOG_SIZE`, `MAX_SSE_CONNECTIONS`, `MAX_CHANNELS`, `CHANNEL_TTL`,
  `MAX_LOGS_PER_CHANNEL`, `MAX_METRICS`, `MAX_SPANS`

And these of its own:

| Variable               | Default                   | Meaning                                                           |
| ---------------------- | ------------------------- | ----------------------------------------------------------------- |
| `FTS_MODE`             | `batch`                   | How rows reach the full-text index: `batch`, `deferred` or `sync` |
| `ID_MODE`              | (unset)                   | `random` gives nanoids; otherwise ids are time-ordered            |
| `INGEST_QUEUE_BATCHES` | `1024`                    | Batches queued for the writer before requests wait (backpressure) |
| `SSE_BUFFER_BATCHES`   | `256`                     | Batches a slow SSE client may fall behind before it skips some    |
| `DASHBOARD_DIR`        | `packages/dashboard/dist` | The dashboard build to serve in production                        |

## Parity with the Bun server

Responses were compared request by request, status, body and headers, with the
in-memory buffer at 5000, 2 and 0 logs per channel, with an API key, in
production and with `CORS_ORIGIN=*`: between 84 and 92 requests per mode. They
are identical, apart from the port number printed on the landing page.

Two things were not compared: the SSE stream beyond its events, and the text
of SQLite's own error messages on `/api/sql`, which can differ because the two
servers link different SQLite builds.

## Why it is faster

Profiling the Bun server under load showed 74% of its CPU inside the SQLite
`INSERT`, and most of that in the `logs_fts_insert` trigger, which added each
row to the FTS5 index with its own statement. Two changes account for most of
the gain. Neither needs Rust, and the Bun server now has both:

1. **Bulk full-text indexing.** No insert trigger. The writer adds the rows of
   a transaction to `logs_fts` with one `INSERT ... SELECT` (`batch`), or in
   chunks while the ingest queue is empty (`deferred`).
2. **Time-ordered ids.** Random nanoids land on random pages of the primary-key
   index; ordered ids append to it.

What Rust adds on top is a dedicated writer thread, so JSON parsing runs on
other cores, backpressure through a bounded queue, and the `deferred` mode.

## Measurements

[`docs/benchmarks.md`](../../docs/benchmarks.md) has the full comparison with
the Bun server: throughput, latency, CPU and memory, and how to reproduce it
with `bench/bench.py`. In short, at peak on OTLP:

| Server                           | Logs/s  | p50 / p99 latency | CPU cores | Search          |
| -------------------------------- | ------- | ----------------- | --------- | --------------- |
| Bun                              | 83,800  | 37 / 68 ms        | 1.1       | immediate       |
| Rust, `FTS_MODE=batch` (default) | 117,700 | 32 / 60 ms        | 2.0       | immediate       |
| Rust, `FTS_MODE=deferred`        | 195,100 | 23 / 32 ms        | 2.5       | trails the load |

With the Bun server's original schema (`FTS_MODE=sync`: a per-row insert
trigger, and random ids) this server stored about 44,000 logs per second and
the Bun server 40,000.

## Sharing a database with the Bun server

Both servers use the same tables and can open the same file one after the
other, never at the same time. In `batch` mode this server leaves the file
exactly as the Bun server does. `deferred` adds the `logs_fts_state` table with
the highest indexed rowid; whichever server opens the file next (the Bun
server, or this one in another mode) indexes the rows above it and drops the
table.
