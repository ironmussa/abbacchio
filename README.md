# Abbacchio

**Observability built for coding agents.** Abbacchio collects the logs, metrics and traces of your app while you develop, and gives your agent the feedback it is missing: what the code did when it ran.

An agent that only reads source code guesses. With Abbacchio it can see the errors, the slow spans and the noisy logs of the last run, fix the cause, and check with new data that the fix worked. That loop ships ready to use as two skills, with a third that makes an app send that data in the first place:

| Skill                       | What your agent can do with it                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `instrument-with-abbacchio` | Make an app send its logs, metrics and traces, new or with gaps, and check that they arrive             |
| `abbacchio-query`           | Answer "what happened?": find errors, follow a trace, measure how long something takes                  |
| `find-problems`             | Check for each type of problem: errors, frozen screens, slow operations, repeated work, memory, noise   |
| `improve-from-telemetry`    | Go from the data to a verified fix: rank the problems, find the code, fix the cause, confirm it is gone |

```bash
npx skills add ironmussa/abbacchio --skill instrument-with-abbacchio --skill abbacchio-query --skill find-problems --skill improve-from-telemetry
```

Then ask in plain words: "fix the errors in the logs", "why is this endpoint slow?", "did my change cause a regression?".

It is also a real-time dashboard for people. It works with **any logging library** (Pino, Winston, Bunyan, plain console, Python `logging`) and with any OpenTelemetry exporter, and it runs with one command.

## Features

- **Agent skills included** - query the telemetry and turn it into verified fixes
- **MCP server** - search logs, follow traces and compare versions from any MCP client
- **Multi-logger support** - Pino, Winston, Bunyan, Console, Python, or any HTTP client
- **OpenTelemetry native** - OTLP/HTTP JSON receiver for logs, metrics, and traces
- **Real-time streaming** - new logs reach the dashboard over Server-Sent Events
- **Multi-channel support** - view several apps in one dashboard
- **Searchable** - full-text search across the message and every field
- **Filterable** - by log level, channel, and namespace
- **SQL access** - query logs, spans and metrics with read-only SQL
- **Browser monitor** - process memory, main-thread load, animations and CPU profiles of frozen frames, read from outside the page
- **What changed?** - one call tells your agent which errors are new and which spans got slower or started to fail, against the days before
- **Regression checks** - compare a span or metric between two versions and get a verdict
- **SQLite persistence** - one file on the server, or fully in memory

## What It Captures

Logs are the start. Everything below lands in the same database under one channel per app, so one SQL query can put a slow click next to the requests and the server logs of the same moment.

### From the browser

`@abbacchio/browser-transport` captures what DevTools shows you and then forgets when the tab closes. Each kind is switched on by its own option.

| Signal                | What gets recorded                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Console**           | Every `console.log`, `info`, `warn`, `error` and `debug`, with its arguments. One import turns it on                      |
| **Errors**            | Uncaught exceptions and unhandled promise rejections, with their stack                                                    |
| **Network**           | `fetch`, `XMLHttpRequest` and WebSockets: method, URL, status and duration. Responses of 400 and above arrive as warnings |
| **Web Vitals**        | LCP, INP, CLS, FCP and TTFB, each as a log with its rating (good, needs improvement, poor) and as a metric                |
| **Main-thread jank**  | Long tasks over 50 ms, with the script the browser blames. These are the `[Violation]` warnings DevTools never logs       |
| **Slow interactions** | Clicks, key presses and message handlers that took too long, with the element they hit                                    |
| **Heap memory**       | JavaScript heap used, allocated and limit, sampled on an interval (Chromium)                                              |
| **Memory profiling**  | A run you start from the console: heap plus counts of DOM elements, canvases, images and any selector or value you add    |
| **Your own**          | Metrics (`log.metric`), spans (`log.startSpan`) and `traceWithMemory`, which records what one operation cost in memory    |

The memory profiler is the tool for a leak in a tab that stays open for hours: it keeps a bounded history, marks named checkpoints, and stores each run so it can be compared after the tab is gone. See [Browser Memory Profiling](docs/memory-profiling.md).

### From outside the page: the browser monitor

The page can only measure itself, and only while it still answers. `abbacchio monitor chrome` watches the browser from outside: nothing is installed in the app, and it keeps sampling while the app reloads, hangs or crashes. A development server runs it on its own.

| Signal                 | What gets recorded                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Process memory**     | What the operating system says each browser process holds: the real cost of a tab, including rendering, workers and WebAssembly     |
| **Tab counters**       | JavaScript heap, DOM nodes (attached or not) and event listeners                                                                    |
| **Main-thread load**   | The share of time the tab spent working, split into JavaScript, layout and style recalculation, with layouts and recalcs per second |
| **Running animations** | How many run, how many of them outside the window, and their names. An animation nobody sees still makes the browser draw frames    |
| **Long frames**        | The longest frame that froze the tab since the last sample, and how many there were                                                 |
| **CPU profile**        | For a long frame, the functions the time went to and the code of yours that asked for it, with file and line                        |
| **Heap snapshot**      | `abbacchio monitor heap` says what fills a tab's memory: script text, array buffers, large strings, detached DOM nodes              |

It also answers "what is wrong?" directly. `GET /api/monitor/findings` (and the `monitor_findings` MCP tool) applies rules to the recent samples and reports memory above a limit, a sudden jump, a low point that keeps rising, a main thread that stays busy, or a frame that blocked it.

Process memory needs nothing. The tab counters need a browser started with `--remote-debugging-port`, and long frames with their CPU profile are opt-in, because starting the profiler pauses the tab for a moment. See [Browser Monitor](docs/chrome-monitor.md).

### From Node.js

| Signal      | What gets recorded                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| **Logs**    | Everything Pino, Winston, Bunyan or the console emit, with their structured fields                                 |
| **Spans**   | Named operations with exact sub-millisecond durations, attributes, status and parent, so a request reads as a tree |
| **Metrics** | Gauges, sums and histograms with attributes                                                                        |
| **Memory**  | `traceWithMemory` wraps an operation and records its memory before, after and the difference                       |
| **Version** | `service.version` and the other resource attributes on every record, which is what makes two builds comparable     |

### From Python

Logs from `logging`, structlog and loguru, with their structured fields.

### From anything else

Any OpenTelemetry SDK that exports OTLP/HTTP JSON, in any language, and plain JSON posted to `/api/logs`.

## Quick Start

### 1. Start the server

You only need [Bun](https://bun.sh):

```bash
bunx @abbacchio/api sandbox
```

The API and the dashboard are both at http://localhost:4000. The sandbox is made for local work: no API key, no rate limit, SQL queries on. It starts with an empty database every time; add `--keep` to keep the data between runs.

For a server that stays up, run `bunx @abbacchio/api` with `NODE_ENV=production` and an `API_KEY`, or with accounts for a team. See [Configuration](docs/configuration.md#access) and [Deploy on Railway](docs/deploy-railway.md).

To work on Abbacchio itself, clone the repository instead:

```bash
bun install
bun run dev      # API at http://localhost:4000, dashboard at http://localhost:5173
```

### 2. Send logs

```bash
npm install @abbacchio/transport
```

```typescript
import pino from 'pino';

const logger = pino({
  transport: {
    targets: [
      { target: 'pino-pretty' },
      {
        target: '@abbacchio/transport/pino',
        options: {
          endpoint: 'http://localhost:4000',
          serviceName: 'my-app', // the channel in the dashboard
        },
      },
    ],
  },
});

logger.info({ user: 'john' }, 'User logged in');
```

The transport also reads the standard `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` and `OTEL_EXPORTER_OTLP_HEADERS` variables, so the options can stay empty. Explicit options win over the environment.

### 3. Open the dashboard

Go to http://localhost:4000 and pick your channel.

## Packages

Every package carries the same version and is released together.

| Package                                                      | Registry | What it is                                                |
| ------------------------------------------------------------ | -------- | --------------------------------------------------------- |
| [`@abbacchio/api`](packages/api)                             | npm      | The server and the dashboard, run with `bunx`             |
| [`@abbacchio/transport`](packages/transport)                 | npm      | Node.js transports: Pino, Winston, Bunyan, console        |
| [`@abbacchio/browser-transport`](packages/browser-transport) | npm      | Browser logger, console capture, web vitals, React hooks  |
| [`@abbacchio/otlp-core`](packages/otlp-core)                 | npm      | Shared internals of both transports (installed with them) |
| [`@abbacchio/mcp`](packages/mcp)                             | npm      | MCP server for Claude Code and other agents               |
| [`abbacchio-transport`](python)                              | PyPI     | Python transports: `logging`, structlog, loguru           |

An experimental Rust server lives in [`packages/api-rs`](packages/api-rs). It reads and writes the same database and is not published.

## OpenTelemetry (OTLP) Support

Abbacchio natively accepts **OTLP/HTTP JSON** for logs, metrics, and traces. This means you can use any OpenTelemetry-compatible exporter, including `pino-opentelemetry-transport`, to send data to Abbacchio without installing `@abbacchio/transport`.

### Using pino-opentelemetry-transport

```bash
npm install pino pino-opentelemetry-transport
```

```typescript
import pino from 'pino';

const logger = pino({
  level: 'debug',
  transport: {
    target: 'pino-opentelemetry-transport',
    options: {
      loggerName: 'my-app',
      serviceVersion: '1.0.0',
      resourceAttributes: {
        'service.name': 'my-app', // Used as channel in Abbacchio
      },
    },
  },
});

logger.info({ userId: 42, action: 'login' }, 'User logged in');
logger.warn({ latency: 1500 }, 'Slow response detected');
logger.error({ code: 'ERR_TIMEOUT' }, 'Connection timeout');
```

Set the environment variables before running your app:

```bash
OTEL_EXPORTER_OTLP_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4000
node app.js
```

> **Important**: Use `http/json` as the protocol, not `http`. With `http` the SDK defaults to protobuf (binary), which Abbacchio does not support.

### OTLP Endpoints

| Signal  | Endpoint           | Description                  |
| ------- | ------------------ | ---------------------------- |
| Logs    | `POST /v1/logs`    | OTLP JSON log records        |
| Metrics | `POST /v1/metrics` | OTLP JSON metric data points |
| Traces  | `POST /v1/traces`  | OTLP JSON trace spans        |

The `service.name` resource attribute is used as the **channel** in Abbacchio. If not present, falls back to the `X-Channel` header or `default`.

### Switching to production observability

Since Abbacchio speaks standard OTLP, switching to a production backend is just changing one environment variable:

```bash
# Development → Abbacchio
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4000

# Production → OpenObserve, Grafana, Datadog, etc.
OTEL_EXPORTER_OTLP_ENDPOINT=https://your-otel-collector:4318
```

No code changes required.

### Metrics and spans from code

The transports send logs. For metrics and spans, create one client per process with `createClient` (from `@abbacchio/transport` in Node.js and Bun, from `@abbacchio/browser-transport` in the browser). It takes the same options as the transports (`endpoint`, `serviceName`, `resourceAttributes`, `enabled`) and reads the same `OTEL_*` variables.

```typescript
import { createClient } from '@abbacchio/transport';

export const telemetry = createClient({
  serviceName: 'my-app', // the channel
  resourceAttributes: { 'service.version': process.env.APP_VERSION ?? 'dev' },
  enabled: process.env.NODE_ENV !== 'test',
});

// A gauge or a sum: one data point. Give every metric a unit.
telemetry.addMetric({
  name: 'jobs.queued',
  unit: '{job}',
  type: 'gauge',
  value: queue.length,
  attributes: { queue: 'emails' },
});

// A histogram: one observation; the client builds the buckets on flush.
telemetry.addHistogram({
  name: 'http.server.duration',
  unit: 'ms',
  value: elapsedMs,
  attributes: { route: '/orders/:id', method: 'GET' },
});

// Flush what is pending before the process exits.
process.on('beforeExit', () => telemetry.close());
```

To record an operation, wrap it in `withSpan`. The logs written inside it, also after an `await`, are linked to its trace, and inner spans become its children:

```typescript
import { traceHeaders, withSpan } from '@abbacchio/transport';

// `traceparent` is the header of the request being served, so its trace continues here.
await withSpan(telemetry, { name: 'orders.save', kind: 2, traceparent }, async (span) => {
  log.info('saving order');
  await fetch(stockUrl, { method: 'POST', headers: { ...traceHeaders() } }); // and goes on there
  span.attributes['order.items'] = items.length;
});
```

The Winston, Bunyan and console transports and `createPinoStream` link the logs by themselves. Pino with a worker transport needs `pino({ mixin: traceMixin }, transport)`. From other loggers, the server also links a log that carries `trace_id` / `span_id` or a `traceparent`.

`traceWithMemory` does the same and also records the memory the function took:

```typescript
import { traceWithMemory } from '@abbacchio/transport';

const order = await traceWithMemory(
  telemetry,
  { name: 'orders.load', attributes: { source: 'db' } },
  () => db.loadOrder(id),
);
```

Keep metric attributes to a few known values (a route template, a queue name, a status): an id or a number in an attribute makes one series per value. Ids belong in logs and spans.

### Tracing & Memory Diagnostics

Abbacchio provides built-in utilities to measure execution time and memory consumption for specific operations, tracking the memory delta as OTLP Spans. This works universally across both Node.js (`process.memoryUsage`) and Chromium-based browsers (`performance.memory`).

#### In Node.js (Backend)

```typescript
import { traceWithMemory } from '@abbacchio/transport';

import { telemetry } from './lib/telemetry.js'; // Your AbbacchioClient instance

await traceWithMemory(telemetry, 'heavy_video_processing', async () => {
  // Heavy operations here...
  await processVideoFile();
});
```

#### In the Browser (React)

```tsx
import { useLogger } from '@abbacchio/browser-transport/react';

function VideoProcessor() {
  const logger = useLogger();

  const handleUpload = async () => {
    await logger.traceWithMemory('video_upload_process', async () => {
      // The logger measures time and memory delta automatically
      await uploadFile(file);
    });
  };

  return <button onClick={handleUpload}>Upload</button>;
}
```

This will generate an OTLP Span containing the duration and exact memory metrics (`memory.delta_bytes`, `memory.is_leak_suspect`, etc.), allowing you to instantly pinpoint memory leaks caused by specific user interactions or backend processes.

## Coding Agents

Abbacchio is meant to be read by an agent as much as by a person. There are two ways in, and they work together.

### Skills

Three [agent skills](https://code.claude.com/docs/en/skills) teach an agent the whole loop: make the app send its data, read what it sent, and turn that into fixes. They work in any project, whatever its language, and need only Bun and a running server.

```
instrument-with-abbacchio ──▶ abbacchio-query ──▶ find-problems ──▶ improve-from-telemetry
 make the app send it          read what it did      fix what the data shows
        ▲                                                     │
        └──────────── a cause needs a signal that is missing ─┘
```

**`instrument-with-abbacchio`: make the app send its data.** For a new app with no logging, or one whose telemetry has gaps. It takes an inventory (processes, logging libraries, stray `console.*`, what already arrives), proposes a plan and waits for approval, then wires one logger and one telemetry client per process, moves stray output onto the logger, adds the signals that matter (a metric, a span or a log, chosen by how often the thing happens) and checks that each one arrives. Its rules keep the data readable by the other two: a unit on every metric, no ids in metric attributes, measure only work.
Ask: "send this app's logs to Abbacchio", "add telemetry to the worker", "why don't I see this service in Abbacchio?".

**`abbacchio-query`: answer "what happened?".** Read-only. It knows the schema, the SQL endpoint, the MCP tools and the query recipes: errors in a window, everything one trace did, how long an operation takes, a metric over time, two versions compared.
Ask: "show the errors of the last hour", "how long does `db.query` take?", "follow this trace".

**`find-problems`: know what is wrong without knowing what to ask.** It runs one check per type of problem and answers found, clear or no data for each, with a guide to confirm it and its false positives.

**`improve-from-telemetry`: go from the data to a verified fix.** It ranks what is wrong (errors, failing and slow spans, noisy logs, what metrics add up to over a day, the callers that poll and the bytes they move), finds the code behind each problem, says whether its cause is in the code or in the design, presents a plan and waits, fixes the cause and checks with new data that it is gone.
Ask: "fix the errors in the logs", "make this faster", "did my change cause a regression?".

Install them in your project:

```bash
npx skills add ironmussa/abbacchio --skill instrument-with-abbacchio --skill abbacchio-query --skill find-problems --skill improve-from-telemetry
```

Each skill brings a script you can also run yourself:

```bash
bun .claude/skills/instrument-with-abbacchio/inventory.ts .  # what the app sends, and where it does not
bun .claude/skills/abbacchio-query/sql.ts "SELECT level_label, COUNT(*) AS n FROM logs GROUP BY 1"
bun .claude/skills/find-problems/detect.ts                # every type of problem, last 24 h
bun .claude/skills/improve-from-telemetry/triage.ts 60    # what went wrong in the last hour, ranked
bun .claude/skills/improve-from-telemetry/triage.ts 1440  # what costs the most over a day: metric totals, pollers, bytes
```

### MCP server

`@abbacchio/mcp` gives an agent tools to search logs, follow a trace, read metrics, run SQL and compare two versions:

```json
{
  "mcpServers": {
    "abbacchio": {
      "command": "bunx",
      "args": ["@abbacchio/mcp"]
    }
  }
}
```

See [Claude Code](docs/claude-code.md) for the tools and the setup.

## High-Throughput & Agent Sandboxes

To start a throwaway instance with one command (no Docker, no clone), you only need [Bun](https://bun.sh):

```bash
bunx @abbacchio/api sandbox --env-file .abbacchio.env &
source .abbacchio.env        # OTEL_EXPORTER_OTLP_ENDPOINT, ABBACCHIO_URL, ...
```

The sandbox runs with anonymous access, no rate limit and the SQL endpoint on, and it wipes its database on every start. It also serves the dashboard.

To check a code change for performance regressions in one step, run `abbacchio bench`. It runs your command against `HEAD` (in a temporary worktree) and against your working tree, compares every span, and exits `1` on a regression:

```bash
bunx @abbacchio/api bench --setup "bun install" --run "bun run load-test"
```

See [Comparing Versions](docs/performance-comparison.md).

Abbacchio is optimized to handle massive amounts of logs quickly. Logs get time-ordered ids and reach the full-text index in bulk, once per write batch. [Benchmarks](docs/benchmarks.md) has the numbers.

For ephemeral environments like AI Agent Sandboxes where you don't need persistent disk storage, you can run Abbacchio entirely in-memory with strict memory bounding. Set the following environment variables:

```bash
SQLITE_PATH=":memory:"       # Run completely in RAM (lightning fast, no disk I/O)
SQLITE_MAX_LOGS="50000"      # Strictly bounds memory size (~50MB) via O(1) rowid pruning
SQLITE_TTL_MS="1800000"      # Optional: Automatically prune logs older than 30 minutes
```

This configuration guarantees your sandbox will not hit an Out-Of-Memory (OOM) error, even if an agent spams millions of logs, while keeping ingestion speed at its absolute maximum.

## Documentation

- [OpenTelemetry](docs/opentelemetry.md) - OTLP integration and pino-opentelemetry-transport
- [Browser Memory Profiling](docs/memory-profiling.md) - Track heap, DOM, and application counters over time
- [Browser Monitor](docs/chrome-monitor.md) - Sample a running browser's process memory and tab load from outside the page
- [Transports](docs/transports.md) - Pino, Winston, Bunyan, Console, HTTP
- [API Reference](docs/api.md) - REST endpoints and log format
- [Comparing Versions](docs/performance-comparison.md) - Detect performance regressions between builds
- [Benchmarks](docs/benchmarks.md) - Throughput, latency and memory under load
- [Channels](docs/channels.md) - Multi-channel support
- [Dashboard](docs/dashboard.md) - URL parameters and filtering
- [Claude Code](docs/claude-code.md) - Skills and the MCP server
- [Configuration](docs/configuration.md) - Environment variables
- [Development](docs/development.md) - Contributing and releasing

## License

MIT
