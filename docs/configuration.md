# Configuration

To run a shared server for a team, see [Deploy on Railway](deploy-railway.md).

## Environment Variables

| Variable                      | Default                 | Description                                                                                                                                                                                    |
| ----------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                        | `4000`                  | Server port                                                                                                                                                                                    |
| `API_KEY`                     | -                       | One key that can do everything, sent as `X-API-KEY`. The dashboard cannot send it: see [Access](#access). Production needs this, `ABBACCHIO_AUTH=users` or `ALLOW_ANON=true`.                  |
| `ALLOW_ANON`                  | `false`                 | `true` lets a production server run without any credentials.                                                                                                                                   |
| `ABBACCHIO_AUTH`              | -                       | `users` turns on accounts, roles and API keys (see [Access](#access)).                                                                                                                         |
| `ABBACCHIO_AUTH_SECRET`       | -                       | Signs the sessions, at least 32 characters (`openssl rand -base64 32`). Required with `users`. Changing it signs everybody out.                                                                |
| `ABBACCHIO_PUBLIC_URL`        | `http://localhost:PORT` | The address people open, without a path. Required with `users` in production.                                                                                                                  |
| `ABBACCHIO_AUTH_DB`           | `~/.abbacchio/auth.db`  | SQLite file with the accounts and keys, whatever the storage engine. It cannot be `SQLITE_PATH` or inside the Parquet archive.                                                                 |
| `ABBACCHIO_ADMIN_EMAIL`       | -                       | Email of the first admin, created when there is none.                                                                                                                                          |
| `ABBACCHIO_ADMIN_PASSWORD`    | -                       | Their temporary password, at least 12 characters.                                                                                                                                              |
| `ABBACCHIO_ADMIN_RESET`       | `false`                 | `true` gives that admin the password above again at startup.                                                                                                                                   |
| `TRUST_PROXY`                 | `false`                 | `true` takes the client address from the proxy's headers. Only behind a proxy that sets them.                                                                                                  |
| `CLIENT_IP_HEADER`            | -                       | With `TRUST_PROXY=true`, the only header to read the address from, such as `X-Real-IP`. Name one the proxy always overwrites: clients can forge the others.                                    |
| `ENABLE_RATE_LIMIT`           | `true`                  | `false` turns off the limit of requests per client address.                                                                                                                                    |
| `RATE_LIMIT_MAX`              | `1000`                  | Requests one address may send per `RATE_LIMIT_WINDOW`.                                                                                                                                         |
| `RATE_LIMIT_WINDOW`           | `60000`                 | Length of that window in ms.                                                                                                                                                                   |
| `ENABLE_SQL_ENDPOINT`         | on outside production   | `true` allows `POST /api/sql` in production. A remote MCP server needs it.                                                                                                                     |
| `CORS_ORIGIN`                 | any loopback origin     | CORS allowed origins (comma-separated for multiple)                                                                                                                                            |
| `MAX_LOGS_PER_CHANNEL`        | `5000`                  | Max logs retained **in the in-memory ring buffer** per channel. `0` = retain nothing (disk-only mode — see below).                                                                             |
| `MAX_CHANNELS`                | `10000`                 | Max registered channels in memory, applied separately to the log, metric, and trace buffers (LRU eviction beyond this).                                                                        |
| `CHANNEL_TTL`                 | `86400000` (24h)        | A channel with no activity for this long is dropped from the in-memory buffer. Does **not** delete its persisted SQLite rows.                                                                  |
| `MAX_SSE_CONNECTIONS`         | `200`                   | Max concurrent `/api/stream` (SSE) connections. Further connections get `503` until one closes.                                                                                                |
| `ABBACCHIO_STORAGE`           | `sqlite`                | Storage engine: `sqlite` or `duckdb-parquet` (see [below](#duckdb--parquet)). The MCP server reads it too: set the same value for both.                                                        |
| `ABBACCHIO_DATA_DIR`          | `~/.abbacchio`          | Directory of the `duckdb-parquet` storage.                                                                                                                                                     |
| `ABBACCHIO_ARCHIVE_MAX_BYTES` | `20000000000` (20 GB)   | Size the Parquet archive may reach. Over it, the oldest days are deleted.                                                                                                                      |
| `ABBACCHIO_DUCKDB_MEMORY`     | `512MB`                 | Memory DuckDB may use.                                                                                                                                                                         |
| `SQLITE_PATH`                 | `~/.abbacchio/logs.db`  | Path to the SQLite database. The MCP server reads the same default, so leave it unset (or set it to the same value for both). Use `:memory:` for an ephemeral RAM database (wiped on restart). |
| `SQLITE_MAX_LOGS`             | `100000`                | Max logs kept on disk **per channel**. A channel's older logs are pruned by rowid. `0` = unlimited.                                                                                            |
| `SQLITE_MAX_METRICS`          | `SQLITE_MAX_LOGS`       | Max metric data points kept on disk per channel. `0` = unlimited. Metrics usually arrive much faster than logs: give them their own number.                                                    |
| `SQLITE_MAX_TRACES`           | `SQLITE_MAX_LOGS`       | Max spans kept on disk per channel. `0` = unlimited.                                                                                                                                           |
| `SQLITE_TTL_MS`               | `0`                     | Time-based retention in ms. If > 0, logs older than this are pruned. `0` = disabled (count-cap only).                                                                                          |
| `SQLITE_EPHEMERAL`            | `false`                 | If `true`, deletes the SQLite database file on startup.                                                                                                                                        |
| `SQLITE_CACHE_SIZE`           | `-64000` (64 MB)        | SQLite page cache. Negative = KiB. Lower to reduce RAM footprint.                                                                                                                              |
| `SQLITE_MMAP_SIZE`            | `268435456` (256 MB)    | Memory-mapped I/O size in bytes. Set `0` to disable mmap and minimize RAM.                                                                                                                     |
| `DASHBOARD_DIR`               | -                       | Directory with a built dashboard to serve in production. Defaults to `dist/dashboard` in the published package, or `packages/dashboard/dist` in the monorepo.                                  |
| `ABBACCHIO_QUIET`             | `false`                 | If `true`, skip the startup banner, the request log and the anonymous-access warning. `abbacchio sandbox` sets it.                                                                             |
| `MONITOR_CHROME`              | on in development       | Sample the host's browser from the server process (see [Browser Monitor](chrome-monitor.md)). On when `NODE_ENV` is unset or `development`; `true` / `false` force it.                         |
| `MONITOR_CHROME_INTERVAL`     | `30`                    | Seconds between the monitor's samples.                                                                                                                                                         |
| `MONITOR_CHROME_PROCESS`      | `chrome`                | Browser executable to sample, without extension (`msedge`, `chromium`).                                                                                                                        |
| `MONITOR_CHROME_CDP_PORT`     | -                       | The browser's `--remote-debugging-port`. Adds per-tab counters to the samples.                                                                                                                 |
| `MONITOR_CHROME_PROFILE`      | `false`                 | `true` reads each tab's long frames and takes a CPU profile of them. Needs `MONITOR_CHROME_CDP_PORT`.                                                                                          |
| `MONITOR_CHROME_CHANNEL`      | `chrome-monitor`        | Channel the samples are stored in.                                                                                                                                                             |

## Access

| Mode  | How to turn it on                         | Who can use the server                                  |
| ----- | ----------------------------------------- | ------------------------------------------------------- |
| open  | nothing (`ALLOW_ANON=true` in production) | Anyone who reaches it                                   |
| key   | `API_KEY`                                 | Programs that send the key. The dashboard does not work |
| users | `ABBACCHIO_AUTH=users`                    | People who sign in, and programs with their own keys    |

```bash
ABBACCHIO_AUTH=users
ABBACCHIO_AUTH_SECRET=<openssl rand -base64 32>
ABBACCHIO_PUBLIC_URL=https://logs.example.com
ABBACCHIO_ADMIN_EMAIL=you@example.com
ABBACCHIO_ADMIN_PASSWORD=<temporary, 12 characters or more>
```

|                        | Read |       Send logs       | Delete logs | Manage people and apps |
| ---------------------- | :--: | :-------------------: | :---------: | :--------------------: |
| Admin                  | yes  |          yes          |     yes     |          yes           |
| Reader                 | yes  | if an admin allows it |     no      |           no           |
| App (cannot sign in)   |  no  |          yes          |     no      |           no           |
| `API_KEY`, if also set | yes  |          yes          |     yes     |           no           |

- **Everybody reads every channel.** There are no permissions per channel.
- **People** are created by an admin, who gives them a temporary password. Until they
  replace it, they and their keys can do nothing else (`403 PASSWORD_CHANGE_REQUIRED`).
- **Keys** are created under the account menu. Each person makes their own, for
  example for the MCP server; admins make the ones of the apps. A key never has more
  permissions than its owner, never deletes logs or manages accounts, and is shown once.
- **Blocking** or deleting an account, or revoking a key, applies at once.
- **Resetting a password** closes the person's sessions but not their keys. If someone else had
  the password, revoke the keys too.
- **`API_KEY` keeps working** in users mode, so existing senders do not break. Remove it
  when each app has its own key.
- **A lost admin password:** start once with `ABBACCHIO_ADMIN_RESET=true`, sign in with
  `ABBACCHIO_ADMIN_PASSWORD`, then remove the variable.
- **Back up `ABBACCHIO_AUTH_DB`** with the telemetry. It holds hashes, not passwords or keys.

## Storage & Retention — design decisions

Abbacchio uses **dual storage**: every ingested log is written to _both_ an
in-memory ring buffer and SQLite, in the same request (`logs.handlers.ts`).
These two layers serve different jobs.

### 1. In-memory ring buffer (`log-buffer.ts`)

- **Always active.** It is written on every log, unconditionally.
- **Two responsibilities:**
  1. **Real-time event bus.** It is an `EventEmitter`; the SSE stream
     (`GET /api/stream`, used by the dashboard's `EventSource`) is driven by
     its `'logs'` event. SQLite has no change-notification mechanism, so this
     is the only way to push new logs to connected clients in real time.
  2. **Fast poll cache.** `GET /api/logs?afterId=X` is served from the buffer
     when possible; it falls back to SQLite when the requested id has aged out
     of the buffer or when server-side filters are active.
- **Bounded by** `MAX_LOGS_PER_CHANNEL`, `MAX_CHANNELS`, `CHANNEL_TTL`.

### 2. SQLite (`database.ts`)

- The durable source of truth and the backend for SQL queries, pagination,
  counts, and full-text search.
- **Retention runs every 30s** (`pruneIfNeeded`) with two independent caps —
  whichever is hit first wins:
  - **Time-based** (`SQLITE_TTL_MS`): deletes logs/metrics/traces older than
    `now - ttl`.
  - **Count-based** (`SQLITE_MAX_LOGS`, `SQLITE_MAX_METRICS`,
    `SQLITE_MAX_TRACES`): keeps only the newest N rows of each table **for
    each channel** (rowid-offset delete on the `(channel)` index, no
    `COUNT(*)`). A channel that writes a lot never pushes out another
    channel's rows, and metrics do not share the logs' number. The most a
    table holds is N times its channels.

### Disk reclamation (incremental auto-vacuum)

`DELETE` alone does **not** shrink the SQLite file — freed pages are reused but
the file stays at its high-water mark. To make retention actually return disk
to the OS, the database is opened with `PRAGMA auto_vacuum = INCREMENTAL` (set
before table creation, with a one-time `VACUUM` to convert pre-existing DBs),
and each prune pass runs `PRAGMA incremental_vacuum`. This keeps `logs.db`
tracking _average_ volume rather than _peak_.

### "Disk-only" mode

To make disk the single source of truth and hold ~nothing in RAM, set
`MAX_LOGS_PER_CHANNEL=0`. The buffer then drops every log immediately _after_
emitting its event, so:

- Real-time SSE streaming still works (events still fire).
- Every read query falls back to SQLite.
- Logs persist only on disk, governed by `SQLITE_TTL_MS` / `SQLITE_MAX_LOGS`.

The buffer object itself cannot be removed — it is the SSE event bus — but in
this mode it stores no logs. Note that SQLite still memory-maps/caches via
`SQLITE_MMAP_SIZE` and `SQLITE_CACHE_SIZE`; lower those to further reduce RAM.

> Tip: with `synchronous = OFF` (the default high-throughput setting), a hard
> crash can lose the last few hundred ms of un-flushed logs. This is an
> intentional speed/durability trade-off appropriate for a log viewer.

## DuckDB + Parquet

`ABBACCHIO_STORAGE=duckdb-parquet` replaces SQLite with a DuckDB file for the
recent days and one compressed Parquet file per table and day for the rest.
Everything stays queryable, from the dashboard, the API and SQL. On a real
database, 964 MB of SQLite became about 25 MB of Parquet plus the last day in
DuckDB. The measurements are in
[storage-experiments.md](storage-experiments.md).

```bash
bun add @duckdb/node-api                      # about 93 MB, only for this engine
abbacchio storage import                      # optional: copy ~/.abbacchio/logs.db (--from <file>)
ABBACCHIO_STORAGE=duckdb-parquet abbacchio start
```

The import needs the server stopped and an empty destination. It does not change
the SQLite file.

```
~/.abbacchio/
├── telemetry.duckdb                          recent rows and the list of archived files
└── archive/logs/2026-12-21/part-1.parquet    one directory per table and UTC day
```

- **Archiving** runs every hour and takes the days that ended at least 24 hours
  ago. Rows leave DuckDB in the same transaction that lists their file, after the
  file is read back and compared, so a crash neither loses nor repeats rows.
- **Retention** is only `ABBACCHIO_ARCHIVE_MAX_BYTES`. The `SQLITE_*` settings do
  not apply.
- **SQL** is DuckDB's dialect. `datetime(x, 'unixepoch')`, `unixepoch()` and
  `json_extract` work as in SQLite. There is no `logs_fts`: use `ILIKE`.
- **Only the server can open the file.** The MCP server asks it over HTTP, so the
  server must be running, with the SQL endpoint enabled.
- **Repeats:** a log or span sent again after its day was archived is stored
  twice. Within the recent days it is recognized, as in SQLite.
- `abbacchio sandbox` and `abbacchio bench` always use SQLite.

Other programs can read the Parquet files directly. Do not delete them by hand:
the server refuses to start when a listed file is missing.

## Example configurations

**Persistent, 7-day retention on disk (recommended for long-lived servers):**

```bash
SQLITE_PATH=~/.abbacchio/logs.db
SQLITE_TTL_MS=604800000      # 7 days
SQLITE_MAX_LOGS=50000        # also cap by count (whichever hits first)
```

**Disk-only (minimal RAM retention):**

```bash
SQLITE_PATH=~/.abbacchio/logs.db
MAX_LOGS_PER_CHANNEL=0       # buffer holds nothing; all reads hit disk
SQLITE_TTL_MS=604800000
```

**Ephemeral / AI agent sandbox (everything in RAM, OOM-bounded):**

```bash
SQLITE_PATH=:memory:
SQLITE_MAX_LOGS=50000        # strictly bounds RAM (~50MB)
SQLITE_TTL_MS=1800000        # prune logs older than 30 min
```
