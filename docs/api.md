# API Reference

## Access

Without `API_KEY` or `ABBACCHIO_AUTH=users`, no route asks for credentials. With either,
every route below needs a key in the `X-API-KEY` header, or the session cookie of the
dashboard in users mode. `GET /health` is always public.

| Permission | Routes                                                         |
| ---------- | -------------------------------------------------------------- |
| write      | `POST /api/logs`, `POST /v1/logs`, `/v1/metrics`, `/v1/traces` |
| read       | every `GET` of telemetry, `/api/stream` and `POST /api/sql`    |
| delete     | `DELETE` of telemetry: admins and `API_KEY`                    |

| Status | `code`                     | Meaning                                            |
| ------ | -------------------------- | -------------------------------------------------- |
| 401    | `UNAUTHORIZED`             | No credentials, or a wrong, expired or revoked key |
| 403    | `PERMISSION_REQUIRED`      | The key or person lacks the permission             |
| 403    | `PASSWORD_CHANGE_REQUIRED` | The owner still has a temporary password           |
| 403    | `SESSION_REQUIRED`         | Only for people who signed in, not for keys        |
| 403    | `ADMIN_REQUIRED`           | Only for admins                                    |
| 403    | `FOREIGN_ORIGIN`           | A page of another website sent the session cookie  |

The routes behind the dashboard's account pages (`/api/auth/*`, `/api/users` and
`/api/keys`) are not a stable API. See [Access](configuration.md#access) to set it up.

## GET /health

Always public. `storage` is `sqlite` or `duckdb-parquet`.

```json
{ "status": "ok", "uptime": 12.5, "channels": 3, "storage": "sqlite" }
```

## POST /api/logs

Ingest logs (single or batch).

**Headers:**

- `Content-Type: application/json` (required)
- `X-Channel: <name>` (optional) - Channel identifier

**Single log:**

```json
{
  "level": 30,
  "time": 1705420800000,
  "msg": "Request completed",
  "namespace": "http",
  "req": { "method": "GET", "url": "/api/users" }
}
```

**Batch:**

```json
{
  "logs": [
    { "level": 30, "msg": "Log 1" },
    { "level": 40, "msg": "Log 2" }
  ]
}
```

**Response:** `201 Created`

```json
{ "received": 2, "channel": "my-app" }
```

## GET /api/logs

Get buffered logs, with optional polling support.

**Query params:**

- `channel` - Filter by specific channel (optional)
- `afterId` - Return only logs after this ID (for incremental polling)

**Response:**

```json
{
  "logs": [
    {
      "id": "abc123",
      "level": 30,
      "levelLabel": "info",
      "time": 1705420800000,
      "msg": "Request completed",
      "channel": "my-app",
      "data": {}
    }
  ]
}
```

## DELETE /api/logs

Clear logs from buffer.

**Query params:**

- `channel` - Clear only specific channel (optional, default: all)

## GET /api/channels

Get list of available channels.

**Response:**

```json
{ "channels": ["default", "api-server", "worker"] }
```

## GET /api/versions

List the `service.version` values seen per channel, with span, metric-point and log counts. Optional `channel` query param.

```json
{
  "versions": [
    {
      "channel": "shop",
      "version": "1.1.0",
      "spans": 1000,
      "metricPoints": 12,
      "logs": 40,
      "firstSeen": 1794110521059,
      "lastSeen": 1794110522158
    }
  ]
}
```

## GET /api/compare

Compare a span or metric between two runs (for example a baseline version and a candidate version). It returns mean, p50, p90, p95, p99 and max for each run, the deltas, and a verdict: `regression`, `improvement`, `no_change` or `insufficient_data`.

```bash
curl 'http://localhost:4000/api/compare?source=span&name=checkout&baselineVersion=1.0.0&candidateVersion=1.1.0'
```

See [Comparing Versions](performance-comparison.md) for every parameter and how values are computed.

## GET /api/changes

What is new or worse in the recent telemetry, compared with the history before it.

```bash
curl 'http://localhost:4000/api/changes?windowMinutes=60&baselineDays=7'
```

| Param           | Meaning                                       | Default |
| --------------- | --------------------------------------------- | ------- |
| `windowMinutes` | The recent period to judge (at most a week)   | `60`    |
| `baselineDays`  | Days of history to compare with (at most 365) | `7`     |
| `channel`       | Only this channel                             | all     |
| `limit`         | Findings returned (at most 100)               | `20`    |

Each finding has a `kind`, a `summary` in one sentence and its numbers:

| Kind            | Reported when                                                                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new-error`     | An error, grouped by the shape of its message, is not in the history                                                                                                    |
| `span-failing`  | At least 3 spans failed and the failure rate rose by 5 points or more                                                                                                   |
| `more-errors`   | An error came at least 5 times and at least twice as often as in its busiest earlier period of the same length                                                          |
| `blocked`       | The interface or the event loop stopped answering for 200 ms or more, at least 5 times. One finding per action near the pauses                                          |
| `metric-slower` | A gauge in milliseconds grew by the rule of `span-slower`                                                                                                               |
| `span-slower`   | The median grew by 1.5x and 10 ms, or the p95 by 2x and 50 ms, and is above what 90% of the earlier periods stayed within. Needs 20 spans for the median, 100 for a p95 |

- `activity` empty means nothing was sent in the window, which is not the same as nothing being wrong.
- `notJudged` lists channels without history: everything in them would look new, so nothing is claimed.
- Of the metrics, only gauges in milliseconds are judged. For the rest the server cannot know whether a higher value is worse. Use `GET /api/compare`.
- `blocked` reads the metrics whose name says a frame, a task or the event loop was blocked: `long_frame`, `longtask`, `long_animation_frame`, `eventloop.delay`. It needs no history, so it also reports what was always slow; `usualBefore` is the number of pauses in the median earlier period that had any.
- The `action` of a `blocked` finding is the span or metric that appears near the pauses at least 5 times more often than chance explains (`lift`), and `pausedShare` is the share of its occurrences that came with a pause. It is a lead, not a proven cause. Transports up to 0.3.1 give every metric the time of its batch; then `notes` says that "near" means within the same few seconds. Record a metric or a span per user action so that there is something to find. `builds` counts the pauses per `service.version`. `rendering` lists the attributes of the `react`/`render` metrics recorded during the pauses.
- "Never seen before" means within `baselineDays` and what retention kept. Keep more history for better answers. The history is read on every call, and a long one blocks the server while it is read (a week with 540,000 spans took about 0.3 s).

## GET /api/monitor/findings

Report what the [browser monitor](chrome-monitor.md)'s recent samples say is wrong.

```bash
curl 'http://localhost:4000/api/monitor/findings?windowMinutes=30'
```

| Param                           | Meaning                                                           | Default              |
| ------------------------------- | ----------------------------------------------------------------- | -------------------- |
| `channel`                       | The monitor's channel                                             | `chrome-monitor`     |
| `windowMinutes`                 | How far back to read (at most 1440)                               | `30`                 |
| `highMb`, `spikeMb`, `risingMb` | Memory limits in megabytes                                        | `2048`, `800`, `200` |
| `risingPct`                     | Growth of a process's low point that counts, in percent           | `20`                 |
| `busyRatio`                     | Main-thread share (0-1) above which a tab is reported             | `0.25`               |
| `blockMs`                       | Length of a frame, in milliseconds, above which a tab is reported | `500`                |
| `minSamples`                    | Samples a series needs before a trend is claimed                  | `6`                  |

```json
{
  "channel": "chrome-monitor",
  "windowMinutes": 30,
  "samples": 5280,
  "truncated": false,
  "lastSampleAt": 1796541148775,
  "coverage": { "tabs": true, "profiles": false },
  "findings": [
    {
      "rule": "memory-spike",
      "subject": "renderer pid 15184",
      "message": "renderer pid 15184 moved between 1,558 MB and 2,722 MB in the window.",
      "evidence": { "lowBytes": 1633681408, "highBytes": 2854223872, "samples": 60 }
    }
  ]
}
```

`samples: 0` means no monitor wrote to the channel in the window.

`coverage` says what the samples can show: `tabs` is false when no tab was
sampled (no `main-thread-busy` is possible), `profiles` is false when no long
frame was read (no `main-thread-blocked` is possible).

A finding may have `details`, an array of lines: the running animations by
name for `main-thread-busy`, the functions of the CPU profile for
`main-thread-blocked`.

## POST /api/sql

Execute SQL queries against stored logs. In production it answers 403 unless
`ENABLE_SQL_ENDPOINT=true`.

**Body:**

```json
{ "sql": "SELECT * FROM logs WHERE level >= 50 LIMIT 10" }
```

**Response:**

```json
{
  "columns": ["id", "level", "msg", "channel", "time"],
  "rows": [...],
  "rowCount": 10,
  "executionTimeMs": 5
}
```

## Log Format

Abbacchio normalizes logs from different libraries:

| Field                 | Type   | Description                                                          |
| --------------------- | ------ | -------------------------------------------------------------------- |
| `level`               | number | Log level (10=trace, 20=debug, 30=info, 40=warn, 50=error, 60=fatal) |
| `time`                | number | Unix timestamp in ms (default: now)                                  |
| `msg` or `message`    | string | Log message                                                          |
| `namespace` or `name` | string | Logger namespace (optional)                                          |
| `...`                 | any    | Additional fields shown in expandable JSON                           |
