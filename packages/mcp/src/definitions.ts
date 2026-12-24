/**
 * The tools this server announces. Kept apart from the entry point so a test
 * can check that every one of them is answered.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

import { MAX_SQL_ROWS } from './source.js';

export const tools: Tool[] = [
  {
    name: 'search_logs',
    description: 'Search logs with text query and filters (including trace correlation).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search for or traceId' },
        channel: { type: 'string' },
        level: { type: 'string', enum: ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] },
        traceId: { type: 'string', description: 'Filter by specific traceId' },
        limit: { type: 'number', default: 50 },
      },
    },
  },
  {
    name: 'get_trace',
    description:
      'Get all spans and logs associated with a specific traceId. Use this for root-cause analysis.',
    inputSchema: {
      type: 'object',
      properties: {
        traceId: { type: 'string', description: 'The hex string traceId' },
      },
      required: ['traceId'],
    },
  },
  {
    name: 'search_spans',
    description: 'Search for spans (traces) by name, channel, or status.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Span name (e.g. HTTP GET /users)' },
        channel: { type: 'string' },
        errorOnly: { type: 'boolean', description: 'Only return spans with error status' },
        limit: { type: 'number', default: 50 },
      },
    },
  },
  {
    name: 'list_metrics',
    description: 'List available metric names and their types.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
      },
    },
  },
  {
    name: 'get_metric_data',
    description: 'Get time-series data for a specific metric.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Metric name' },
        channel: { type: 'string' },
        limit: { type: 'number', default: 100 },
      },
      required: ['name'],
    },
  },
  {
    name: 'query_sql',
    description:
      'Execute arbitrary read-only SQL queries on the Abbacchio database. Use this for advanced correlation or reporting.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: {
          type: 'string',
          description: `The SQL SELECT statement to execute (at most ${MAX_SQL_ROWS} rows are returned)`,
        },
      },
      required: ['sql'],
    },
  },
  {
    name: 'get_channels',
    description: 'List all available log/trace/metric channels.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'what_changed',
    description:
      'What is new or worse in the recent telemetry compared with the history before it. Start here to investigate a problem or to check a change. Reports errors never seen before (new-error), errors more frequent than in any earlier period (more-errors), spans that started to fail (span-failing) and spans or time metrics that got slower (span-slower, metric-slower). It also reports the interface or event loop freezing for 200 ms or more (blocked), even when it always did, with the action near the pauses and what was being drawn, each with counts, first time seen and an example trace. An empty `activity` means nothing was sent in the window, not that nothing is wrong. Channels in `notJudged` have no history to compare with. Metrics other than gauges in milliseconds are not judged: use compare_runs. Requires the Abbacchio API (ABBACCHIO_URL).',
    inputSchema: {
      type: 'object',
      properties: {
        windowMinutes: { type: 'number', description: 'The recent period to judge', default: 60 },
        baselineDays: {
          type: 'number',
          description: 'Days of history before the window to compare with',
          default: 7,
        },
        channel: { type: 'string', description: 'Only this channel' },
        limit: { type: 'number', description: 'Findings returned at most', default: 20 },
      },
    },
  },
  {
    name: 'list_versions',
    description:
      'List the service.version values seen per channel (with span/metric/log counts). Use before compare_runs to pick a baseline and a candidate. Requires the Abbacchio API (ABBACCHIO_URL).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
      },
    },
  },
  {
    name: 'compare_runs',
    description:
      'Compare a span (durations) or metric between two runs — e.g. a baseline version and a candidate version — and report mean/p50/p90/p95/p99 deltas plus a verdict (regression, improvement, no_change, insufficient_data). Runs are selected by service.version, channel and/or epoch-ms time range. Requires the Abbacchio API (ABBACCHIO_URL).',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          enum: ['span', 'metric'],
          description:
            'span = durations of spans named `name`; metric = data points of metric `name`',
        },
        name: { type: 'string', description: 'Exact span or metric name' },
        channel: { type: 'string', description: 'Channel applied to both runs' },
        baselineVersion: { type: 'string' },
        candidateVersion: { type: 'string' },
        baselineChannel: { type: 'string' },
        candidateChannel: { type: 'string' },
        baselineSince: { type: 'number' },
        baselineUntil: { type: 'number' },
        candidateSince: { type: 'number' },
        candidateUntil: { type: 'number' },
        stat: { type: 'string', enum: ['mean', 'p50', 'p90', 'p95', 'p99', 'max'], default: 'p95' },
        threshold: {
          type: 'number',
          description: 'Percent change that counts as a difference',
          default: 10,
        },
        direction: {
          type: 'string',
          enum: ['lower', 'higher'],
          description: 'Which direction is better',
          default: 'lower',
        },
        minSamples: { type: 'number', default: 5 },
      },
      required: ['source', 'name'],
    },
  },
  {
    name: 'monitor_findings',
    description:
      'Report what the browser monitor ("abbacchio monitor chrome") found in its recent samples: a renderer or GPU process above a memory limit (memory-high), memory that jumped inside the window (memory-spike), a low point that keeps climbing (memory-floor-rising), a tab whose main thread stays busy (main-thread-busy, with its running animations by name in `details`), or a frame that blocked a tab (main-thread-blocked, with the functions of its CPU profile in `details`). `samples: 0` means no monitor is writing to the channel, not that nothing is wrong; `coverage.tabs` / `coverage.profiles` false mean the last two rules had nothing to read. Requires the Abbacchio API (ABBACCHIO_URL).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: {
          type: 'string',
          description: "The monitor's channel",
          default: 'chrome-monitor',
        },
        windowMinutes: { type: 'number', description: 'How far back to read', default: 30 },
        highMb: {
          type: 'number',
          description: 'Report a process above this many megabytes',
          default: 2048,
        },
        spikeMb: {
          type: 'number',
          description: 'Report memory that moved by more than this inside the window',
          default: 800,
        },
        busyRatio: {
          type: 'number',
          description: 'Report a tab whose main thread is busier than this share (0-1)',
          default: 0.25,
        },
        blockMs: {
          type: 'number',
          description:
            'Report a tab with a frame that blocked its main thread for this many milliseconds',
          default: 500,
        },
      },
    },
  },
  {
    name: 'analyze_error',
    description: 'Search for logs related to an error message and provide context.',
    inputSchema: {
      type: 'object',
      properties: {
        error: { type: 'string' },
        channel: { type: 'string' },
      },
      required: ['error'],
    },
  },
];
