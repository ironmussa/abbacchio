---
name: improve-from-telemetry
description: Use the logs, traces and metrics stored in Abbacchio to find bugs, slow code paths and noisy logging, propose a plan and wait for approval, then fix and verify the fix with the same telemetry. Use when asked to "fix the errors in the logs", "what is failing", "make it faster", "optimize from traces", "check for regressions", "improve the code using abbacchio", or after a run of an app that sends telemetry to Abbacchio.
---

# Improve from telemetry

Abbacchio stores what an app actually did: its logs, its spans and its metrics.
This skill turns that record into code changes. It is the follow-up to
`abbacchio-query`, which only reads the data: here every finding ends in a fix,
a documented decision not to fix, or a request for the data that is missing.

It works for any project that sends telemetry to Abbacchio (funny, Abbacchio
itself, any app with the Pino/Winston/Bunyan/browser/Python transport).

## The loop

```
1. Triage    → ranked list of problems, with evidence        ┐
2. Locate    → the code that produced each one               │ read-only
3. Diagnose  → root cause, not the symptom                   ┘
4. Plan      → present the plan and STOP until the user approves
5. Fix       → smallest change that removes the cause
6. Verify    → tests + the same query shows the problem gone
```

Steps 1–3 only read: telemetry, code, git history. **Do not edit a file, run a
formatter, install a package or create a branch before the user approves the
plan in step 4.** The only exception is a user who already said, in this
request, to go ahead without asking ("just fix it", "do not ask", "apply
everything"): then show the plan anyway and continue without waiting.

Work one problem at a time, highest impact first. Do not batch unrelated fixes
in one change.

## 1. Triage

First ask what changed. New and worsened problems matter more than old ones,
and the history says which are which. Use the MCP tool `what_changed`, or:

```bash
bun -e "const r = await fetch((process.env.ABBACCHIO_URL||'http://localhost:4000') + '/api/changes?windowMinutes=60&baselineDays=7'); console.log(JSON.stringify(await r.json(), null, 2))"
```

- `firstSeen` and `versions` say when a problem began and with which build:
  look at the commits of that moment.
- Channels in `notJudged` have no history. Say so; do not call their errors new.
- A server older than this endpoint answers 404: go on with the script.

`bun ../find-problems/detect.ts` looks for each type of problem, also the ones
that were always there, and has a guide per type for confirming it. Use it when
the user did not say what is wrong.

Then run the bundled script (`triage.ts` sits next to this file; the paths
below are relative to this skill's directory). It reads one window and prints:

- errors and warnings grouped by shape, failing spans, the slowest spans and
  the noisiest log lines;
- **time metrics by total**: what each Gauge or Histogram measuring time adds
  up to over the window, with its median beside its mean, the share of the
  total held by outliers (points of 10× the median or more), and the attribute
  that splits the total most unevenly (a route, a component, an operation);
- **metrics with no unit**, apart: the script cannot tell a duration from a
  level without one, so read them by name;
- **repeated calls**: each route (from HTTP spans, or from metrics carrying a
  route attribute) with its calls per hour, the share of the app's active
  hours it was called in, the bytes it moved when a size metric carries the
  same route, and a mark on the ones called in nearly every active hour (a
  poller or a periodic refresh).

Run both the last hour (`bun triage.ts 60`) and the last 24 hours
(`bun triage.ts 1440`), and read the **entire** output of each run — polling,
bandwidth, main-thread costs and outlier totals sit in the lower sections and
only show their size over many hours. Capture full output (never pipe through
`head`; use `--json` or read a redirected file if the terminal truncates).

```bash
bun triage.ts 60              # last 60 min, all channels
bun triage.ts 1440            # last 24 hours, all channels
bun triage.ts 60 my-channel   # one channel
bun triage.ts --json          # machine-readable
```

Set `ABBACCHIO_URL` when the server is not on `http://localhost:4000`.

If the script says Abbacchio is down or the window is empty, **say so and
stop**: an empty window is not a healthy app. Ask the user to start Abbacchio
(`bunx @abbacchio/api`) and reproduce the
problem.

Rank what it finds:

| Priority | Signal                                                                                   |
| -------- | ---------------------------------------------------------------------------------------- |
| P0       | `fatal`, crashes, unhandled rejections, data loss, errors on every request               |
| P1       | Error groups that repeat (> 5 in the window) or affect many traces                       |
| P1       | Spans with `status_code = 2` (ERROR)                                                     |
| P2       | Spans whose p95 is far above their p50 (tail latency), or that dominate total time       |
| P1       | `new-error`, `more-errors` and `span-failing` findings of `what_changed`                 |
| P1       | Its `blocked` findings: the screen freezes while a person uses it, even if it always did |
| P2       | Its `span-slower` and `metric-slower` findings                                           |
| P2       | Regressions reported by `compare_runs` / `/api/compare`                                  |
| P2       | Costs that add up: a time metric's total, a poller's calls or bytes per day, a UI        |
|          | block or render repeated thousands of times. Rank them by total, not by p95              |
| P3       | Warnings that repeat, noisy info logs, logs missing context                              |

Triage is complete only when every non-empty section from **both** windows
(60 min and 24 h) is accounted for in the ranked list: error groups, failing
spans, slowest spans, warning groups, time metrics (including outlier share),
metrics with no unit, and repeated calls. Locate and diagnose every P0/P1
finding (including failing spans, not only log errors) and the P2/P3 findings
worth fixing before presenting the plan, so the plan names files and causes,
not guesses.

## 2. Locate

For each problem, find the line that emitted it:

- **Log message**: search the code for a stable fragment of `msg` (drop ids
  and numbers): `Grep "Failed to persist"`. Use `namespace` to narrow the
  directory.
- **Stack trace**: `json_extract(data, '$.err.stack')` or `$.error.stack`
  (key depends on the logger) gives file and line directly.
- **Span**: search for the span name where it is started
  (`startSpan('name'`, `tracer.startActiveSpan('name'`, `withSpan('name'`).
- **Context of a failure**: pull every log of the same trace to see what
  happened before it:

```sql
SELECT datetime(time/1000,'unixepoch') AS at, level_label, namespace, msg, data
FROM logs WHERE trace_id = '<trace-id>' ORDER BY time;
```

```sql
SELECT name, duration_ms, status_code, status_message, parent_span_id
FROM traces WHERE trace_id = '<trace-id>' ORDER BY start_time_ms;
```

## 3. Diagnose

Before writing a fix, state the root cause in one sentence and the evidence
for it. Check the usual causes:

| Symptom                                   | Check                                                                                                                                                                               |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same error at a steady rate               | A retry loop, a poller, or a missing guard on bad input                                                                                                                             |
| Error burst then silence                  | A dependency outage, startup race, or a resource exhausted                                                                                                                          |
| Error only on one `channel`/`instance_id` | Environment/config difference, not the code path                                                                                                                                    |
| `TypeError: cannot read … of undefined`   | Unvalidated input or an API that returns null on a path                                                                                                                             |
| Slow span, high p95 only                  | Lock contention, GC, cold cache, N+1 under some inputs                                                                                                                              |
| Slow span, high p50                       | The algorithm or the query itself: look for missing index, full scan, sync I/O                                                                                                      |
| Many child spans per parent               | N+1: batch it                                                                                                                                                                       |
| Gap between child spans                   | Unmeasured work: CPU, awaits on timers, serialization                                                                                                                               |
| Same log line thousands of times          | Log in a hot loop: lower the level, sample, or aggregate                                                                                                                            |
| Mean far above the median                 | A few outliers hold the total (a suspended tab, a paused process, a timeout). Read the median, and check whether the measurement itself counts time that was not work               |
| A route called in every active hour       | A poller. Check its interval, whether its answer changes between calls, and whether a change event could replace it                                                                 |
| A large response on a frequent call       | The payload repeats what the caller holds: send a version and answer "unchanged", or send a summary and fetch detail on demand                                                      |
| Cost right after a frequent event         | Measure the same metric in the seconds after that event (a focus, a reconnect, a navigation) against the rest of the window                                                         |
| A blocked-thread metric names a file      | The attribute names where the task started (the callback of a fetch, a timer), not what cost the time. Follow it to what that callback triggers: rendering, parsing, a store update |

If the cause cannot be proven from the data, say what telemetry is missing and
add it (a span around the suspect block, an attribute with the input size, the
error object in the log `data`) instead of guessing a fix. The
`instrument-with-abbacchio` skill has the rules for a new signal (a unit on
every metric, no ids in metric attributes) and its `inventory.ts` lists what
an app sends and where it does not.

For a bug, prefer the `diagnosing-bugs` and `tdd` skills when they apply:
write a test that reproduces it first (after the plan is approved).

## 4. Plan

Present the plan, then end your turn and wait. One entry per problem, ranked:

```
### P1 — <short title>
- Evidence: <count / rate / p95, window, channel, a trace_id or sample msg>
- Cause: <one sentence>, or "unproven: <what telemetry is missing>"
- Kind: code or architecture. Code: a bug or an inefficiency in the code that
  changing that code removes (a missing memo, a heavy query, a wrong
  interval). Architecture: the problem follows from how the system is
  designed (nothing pushes a change, so clients poll; a whole payload is
  replaced where a delta would do), and a code change only makes it smaller.
  For architecture, say what the code change buys and what the design change
  would be
- Change: <what you will change> in <file:line>
- Verify: <test to add or run> + <query or /api/compare that must change>
- Risk: <what else the change touches>
```

Then:

- Confirm every non-empty triage section from both windows (60 min and 24 h)
  is accounted for — either planned, left alone with a reason, or flagged as
  unproven.
- List what you found but propose to leave alone, and why (a dependency
  outage, an environment difference, noise below the threshold).
- For a cause that is unproven, the planned change is the telemetry that would
  prove it, not a fix.
- End with an explicit question: which items to apply (all, a subset, or
  none), and anything the user must do (reproduce the scenario, tag a
  `service.version`, start Abbacchio).

Use `AskUserQuestion` (multi-select, one option per item) when it is
available; otherwise ask in text. If the user changes the plan, update it and
confirm again before editing. Apply only the approved items, in the approved
order.

## 5. Fix

- Fix the cause, not the log line. Never "fix" an error by lowering its level
  or deleting the log unless the log itself is the bug (a non-error logged as
  error).
- Keep the change minimal and in the style of the surrounding code.
- When the fix is about performance, change one thing at a time so the
  verification can attribute the gain.
- Improving the telemetry itself counts as a fix: missing `err` objects,
  messages without the id needed to correlate, spans with no attributes, a
  log in a hot path.

## 6. Verify

Run the project's checks (`bun run test`, `bun run lint`, typecheck), then
prove the change with the same data:

- **Errors**: reproduce the scenario, rerun `triage.ts` over a window that
  starts after the fix, and confirm the error group is gone. A group that just
  did not occur in a short window is not proof: say how many times it used to
  occur per minute.
- **Nothing else broke**: ask `what_changed` again over the window after the fix.
- **Performance**: compare before and after. Tag each run with a
  `service.version` (or use separate channels or time ranges) and compare:

```bash
bun -e "const q = new URLSearchParams({source:'span', name:'<span-name>', baselineVersion:'<before>', candidateVersion:'<after>', stat:'p95'}); const r = await fetch((process.env.ABBACCHIO_URL||'http://localhost:4000') + '/api/compare?' + q); console.log(JSON.stringify(await r.json(), null, 2))"
```

`GET /api/versions` lists the versions available. The verdict is one of
`regression`, `improvement`, `no_change`, `insufficient_data`; report it as
given, with the sample counts. For changes to Abbacchio itself, `abbacchio
  bench` compares the working tree against a baseline worktree.

Report each problem as: **finding → cause → change (file:line) → evidence it
is fixed** (or why it was left alone).

## Correlating metrics

The triage names what costs the most; a cause often needs two signals side by
side. Recipes with `bun ../abbacchio-query/sql.ts`, metrics in nanoseconds
(`time_unix_nano / 1000000` for milliseconds):

```sql
-- What happened just before each point of a costly metric: the nearest
-- point of another metric (a request, a render) in the preceding seconds.
WITH costly AS (
  SELECT time_unix_nano / 1000000 AS t, value AS v FROM metrics
  WHERE name = '<costly metric>' AND time_unix_nano >= <since-ns>)
SELECT COALESCE((SELECT json_extract(m.attributes, '$.<key>') FROM metrics m
                 WHERE m.name = '<cause metric>'
                   AND m.time_unix_nano / 1000000 BETWEEN costly.t - 3000 AND costly.t
                 ORDER BY m.time_unix_nano DESC LIMIT 1), '(none)') AS cause,
       COUNT(*) AS n, ROUND(SUM(v)) AS total
FROM costly GROUP BY cause ORDER BY total DESC LIMIT 15;
```

```sql
-- Cost in the seconds after a frequent log line, against the whole window.
WITH e AS (SELECT time AS t FROM logs WHERE msg = '<message>' AND time >= <since-ms>),
     c AS (SELECT time_unix_nano / 1000000 AS t, value AS v FROM metrics
           WHERE name = '<costly metric>' AND time_unix_nano >= <since-ns>)
SELECT ROUND(SUM(v)) AS total,
       ROUND(SUM(CASE WHEN EXISTS (SELECT 1 FROM e WHERE c.t BETWEEN e.t AND e.t + 5000)
                      THEN v ELSE 0 END)) AS after_event
FROM c;
```

The nearest point is a lead, not proof: a cheap call that happens to land
next to a costly frame is a coincidence. Confirm with the code, or with a
metric that measures the suspect directly.

## Querying

The schema, the rules of `/api/sql`, the MCP tools and the query recipes are
in the `abbacchio-query` skill, installed together with this one. Read it for
any query beyond the ones above. Its `sql.ts` runs a query from the shell:

```bash
bun ../abbacchio-query/sql.ts "SELECT ..."
```

## Project notes

A project can keep its own skill with its channels, namespaces and runbooks
(funny: `query-logs`, which also covers client memory and UI slowness). Read
it when the telemetry comes from that project.
