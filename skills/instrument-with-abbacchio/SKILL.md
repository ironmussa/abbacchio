---
name: instrument-with-abbacchio
description: Send an app's logs, metrics and traces to Abbacchio, in a new app with no logging or in one whose telemetry has gaps. Takes an inventory first, proposes a plan and waits for approval, then wires one logger and one telemetry client per process, moves stray console output onto them, adds the signals that matter, and checks in Abbacchio that each one arrives. Use when asked to "add logging", "send the logs to Abbacchio", "instrument this app", "add telemetry / metrics / tracing", "set up observability", or "why don't I see this app in Abbacchio".
---

# Instrument with Abbacchio

Abbacchio can only show what an app sends. This skill makes an app send it,
and makes what it sends useful to the two skills that read it:
`abbacchio-query` (what happened) and `improve-from-telemetry` (what to fix).
Telemetry that has no unit, carries ids in its attributes or measures time
that was not work misleads both of them, so the rules below matter as much as
the wiring.

It works for a new app with no logging at all and for an app that already
sends something: the inventory tells which case it is.

## The loop

```
1. Inventory  → processes, language, loggers, stray output, what already arrives   ┐ read-only
2. Plan       → what to install where, names, which signals; STOP for approval      ┘
3. Base       → one logger and one telemetry client per process
4. Move       → stray console output onto the logger
5. Signals    → entry points, external calls, background work, failures
6. Verify     → run the app and see each new signal in Abbacchio
7. Keep       → a lint rule against stray output, and a list of the signals to keep
```

Steps 1–2 only read. **Do not install a package, edit a file or create a
branch before the user approves the plan.** The only exception is a user who
already said, in this request, to go ahead without asking: then show the plan
anyway and continue.

## 1. Inventory

Run the bundled script from the root of the app (`inventory.ts` sits next to
this file):

```bash
bun <skill-dir>/inventory.ts            # the app in the current directory
bun <skill-dir>/inventory.ts path/to/app
bun <skill-dir>/inventory.ts --json
```

It lists each process it finds (a package with an entry point, a Python
project), the logging libraries and Abbacchio packages each one depends on,
the files that already create a logger or a telemetry client, and the stray
output per package (`console.*`, `print(`) outside tests. When Abbacchio is
reachable (`ABBACCHIO_URL`, default `http://localhost:4000`) it also shows
what arrived in the last 24 hours per channel: logs, metrics, spans, metrics
with no unit, and metric attributes with too many distinct values (ids, raw
paths, numbers stored as attributes).

Read the entry points yourself as well: the script finds packages, not which
of them run as separate processes (a server, a worker, a CLI, a browser
bundle).

From the inventory, decide the case:

| Case    | Signs                              | Plan focus                                                         |
| ------- | ---------------------------------- | ------------------------------------------------------------------ |
| New     | No logger, nothing arrives         | Base for every process, then the first signals                     |
| Partial | Some processes send, others do not | Base for the missing ones, same names as the rest                  |
| Gaps    | Everything sends                   | Stray output, metrics with no unit, id attributes, missing signals |

## 2. Plan

Present the plan, then end your turn and wait:

```
### <process>: <what changes>
- Today: <what the inventory showed>
- Change: <package to install, module to create, files to touch>
- Channel: <service name>   Version: <where service.version comes from>
- Signals: <the logs, metrics and spans to add, each with its unit>
- Verify: <the query that will show it arrived>
```

Name the channels once for the whole app (`<app>-server`, `<app>-worker`,
`<app>-web`): they are how every later query selects a process. End with an
explicit question: which items to apply.

## 3. Base: one logger and one client per process

Each process gets exactly two modules, and every other file imports them:

- **A logger** on the library the process already uses, with the Abbacchio
  transport added beside its console output. If it uses none, pick the common
  one for the stack (Pino for Node, `logging` for Python).
- **A telemetry client** for metrics and spans, with small helpers the rest of
  the code calls (`metric(name, value, { unit, attributes })`,
  `startSpan(name)`), so no file builds OTLP records itself.

Packages, from the Abbacchio repository docs:

| Runtime       | Logs                                                                                                                     | Metrics and spans                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Node / Bun    | `@abbacchio/transport`: `/pino`, `/transports/winston`, `/transports/bunyan`, `/transports/console` (docs/transports.md) | `createClient` from `@abbacchio/transport`: `addMetric`, `addHistogram`, `addSpan`, `flush`, `close` |
| Browser       | `@abbacchio/browser-transport`: `createLogger`, console capture, React provider, web vitals                              | `createClient` from `@abbacchio/browser-transport`                                                   |
| Python        | `abbacchio-transport` (PyPI): `logging`, structlog, loguru                                                               | Any OpenTelemetry SDK exporting OTLP/HTTP JSON                                                       |
| Anything else | Any OpenTelemetry SDK with `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` (not protobuf), or `POST /api/logs`                   | Same SDK, `/v1/metrics` and `/v1/traces`                                                             |

Every process sets the same identity on the logger and the client:

- `serviceName`: the channel from the plan.
- `resourceAttributes['service.version']`: the build (package version, git
  revision). Without it `/api/compare` cannot tell a run before a change from
  one after it.
- `deployment.environment` when the same app runs in several places.
- `enabled`: on when an endpoint is configured, **off in tests** (a test run
  must not fill the channel the app uses).

The transports also read `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`,
`OTEL_RESOURCE_ATTRIBUTES` and `OTEL_SDK_DISABLED`; an explicit option wins.

### Link everything to its trace

An error is only explained by what happened around it. So every log says which
operation it was written in, and one request has one `trace_id` in every
process it passes through. Neither happens by itself: check each of these.

1. **One span per entry point, with the work inside it.** In Node and Bun wrap
   the request, the message or the job in `withSpan`. Everything called from
   there, also after an `await`, joins it: logs carry the trace and inner
   `withSpan` calls become its children. No file passes ids by hand.

   ```ts
   app.use(async (c, next) => {
     const traceparent = c.req.header('traceparent');
     await withSpan(telemetry, { name: c.req.method, kind: 2, traceparent }, async (span) => {
       await next();
       span.name = `${c.req.method} ${routePattern(c)}`; // a pattern, never the raw path
       if (c.res.status >= 500) span.fail(`HTTP ${c.res.status}`);
     });
   });
   ```

2. **Pass it on at the one place requests leave the process** (the HTTP client,
   the RPC or tunnel adapter): `headers: { ...headers, ...traceHeaders() }`.
   **Look for a proxy with a list of allowed headers**: it drops `traceparent`
   in silence, and the trace ends there.
3. **The logger.** The Winston, Bunyan and console transports and
   `createPinoStream` add the trace themselves. Pino with a worker
   (`transport: { target }`) does not know it: add `mixin: traceMixin`.
4. **Long work outlives its request.** An agent run, a queue job or a socket
   gets its own `withSpan`. The trace of a request stops applying 30 s after the
   request ends, so timers it created do not carry it for ever.
5. **The browser has no active trace.** Give each request a span, send
   `span.traceparent` with it, and log its failure with the span's ids:
   `log.error('request failed', { traceId: span.traceId, spanId: span.spanId })`.

`withSpan`, `traceHeaders` and `traceMixin` need `@abbacchio/transport` newer
than 0.3.1. With an older one, do the same with an `AsyncLocalStorage` in the
app and add `traceId` and `spanId` to each log's fields: Abbacchio links those,
OpenTelemetry's `trace_id` / `span_id`, and a logged `traceparent`.

## 4. Move stray output

Replace each `console.*` / `print(` outside tests with the logger, at the
level its meaning has (below), with a namespace per module (`namespace` or a
child logger's `name`), and with its values as fields instead of inside the
message: `log.info('job done', { jobId, ms })`, not `` `job ${jobId} done in ${ms}` ``.

An error is logged with its error object (stack included) and the id that
lets it be correlated (request, job, user action).

## 5. Signals: which, and how

Choose by how often the line happens, not by how important it feels now:

| If the line would say…                                                     | Use                                                        |
| -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| "X happened, value Y", many times (every request, every render, every job) | A **metric**                                               |
| A chain of work across awaits or processes (request → query → response)    | A **span**                                                 |
| A milestone (started, connected, migrated) or an unexpected condition      | A **log**: `info`, `warn`, `error`                         |
| Detail for debugging                                                       | A `debug` log, off in production and switchable at runtime |

Instrument, in order: each entry point (an HTTP route, a message handler, a
job, a CLI command), each call to something outside the process (database,
HTTP, a child process, a queue), background work (pollers, schedulers,
retries) and every failure path.

Rules that keep the data readable:

- **Every metric declares its unit** (`ms`, `s`, `By`, `{request}`…).
  Without one, a duration cannot be told from a level, and
  `improve-from-telemetry` lists it apart instead of ranking its cost.
- **No ids in metric attributes.** A user, request or session id makes one
  series per id and explains nothing. Put routes as templates
  (`/orders/:id`), not raw paths. Ids belong in logs and spans.
- **A number is a value, not an attribute.** A duration or a count put in
  an attribute (`script_ms: 412`) makes one series per value; send it as its
  own metric, or as a span attribute when it describes that one span.
- **Measure only work.** Do not count time the process or the tab was
  suspended, hidden or paused: check visibility or the monotonic clock
  around the measurement and drop the sample when it changed.
- **Bound frequent signals.** A metric emitted per frame or per streamed line
  gets a limit per window (at most N per 10 s) or is aggregated before it is
  sent.
- **Name a size with its unit** (`response.size`, unit `By`) and give it the
  same route attribute as the call's duration, so bytes per route can be
  summed.
- **Never log secrets or personal data**: tokens, passwords, cookies, message
  bodies a user wrote. Log their presence or length instead.
- **Instrumentation is permanent.** Tune a signal with its level or a runtime
  toggle; do not delete it after an investigation. The next investigation
  needs it.

## 6. Verify

Start the app, exercise each instrumented path, and check with
`abbacchio-query` (installed with this skill) that every new signal arrived
with its channel, unit and attributes:

```bash
bun ../abbacchio-query/sql.ts "SELECT channel, COUNT(*) FROM logs WHERE time >= (strftime('%s','now') - 600) * 1000 GROUP BY 1"
bun ../abbacchio-query/sql.ts "SELECT channel, name, unit, COUNT(*) FROM metrics WHERE time_unix_nano >= (strftime('%s','now') - 600) * 1000000000 GROUP BY 1, 2, 3"
bun ../abbacchio-query/sql.ts "SELECT name, COUNT(DISTINCT trace_id) FROM traces WHERE start_time_ms >= (strftime('%s','now') - 600) * 1000 GROUP BY 1"
```

Then run `bun <inventory.ts>` again: stray output and metrics with no unit
should be gone for what the plan covered. **Read its two trace lines per
channel.** Errors written while serving a request should be linked, and a
channel that calls or serves another one should share traces with it. `0%`
means step 3 missed a place: find the hop where the id is lost. Run the triage of
`improve-from-telemetry` over the same minutes to check that no new log line
is now the noisiest.

Run the app's tests and confirm the test run sent nothing.

Report each item as: **signal → where it is emitted (file:line) → the query
that shows it arrived**.

## 7. Keep it

- Add a lint rule that forbids `console.*` / `print(` outside tests and the
  logger module (ESLint/oxlint `no-console`, Ruff `T20`).
- In a TypeScript app linted with oxlint (`bun lint` included), copy `oxlint/`
  from this skill to `tools/oxlint/abbacchio/`, install `@oxlint/plugins`, and
  add it to the config, off in tests:

  ```json
  { "jsPlugins": [{ "name": "abbacchio", "specifier": "./tools/oxlint/abbacchio/index.ts" }] }
  ```

  | Rule                                      | Reports                                                       |
  | ----------------------------------------- | ------------------------------------------------------------- |
  | `abbacchio/metric-needs-unit`             | A metric with no `unit`                                       |
  | `abbacchio/no-unbounded-metric-attribute` | An id, a raw path or a measurement as a metric attribute      |
  | `abbacchio/end-started-span`              | A started span nobody ends, so it is never sent               |
  | `abbacchio/log-caught-error`              | An error logged in a `catch` without the error                |
  | `abbacchio/no-values-in-log-message`      | Values inside the message, which split equal errors into many |

  A rule is `error` once the app has no findings for it. Start the others as
  `warn` and fix them with the plan. The rules match the helper names of this
  skill (`metric`, `recordHistogram`, `startSpan`); `bun self-test.ts` in the
  copied directory checks them.

- **The linter cannot see a missing link between processes**: only the data
  shows it. Run the inventory again after a change to a proxy, a client or a
  middleware.
- Write the signals meant to stay in the project's agent instructions
  (`AGENTS.md`, `CLAUDE.md`): the name, what it is for, and what its absence
  means, so a later change does not delete them as noise.
