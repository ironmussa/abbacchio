#!/usr/bin/env bun
/**
 * Abbacchio MCP Server
 *
 * Enables Claude Code to search and analyze logs, metrics, and traces stored by Abbacchio.
 * Reads from SQLite database (default ~/.abbacchio/logs.db or SQLITE_PATH).
 */

import { homedir } from 'os';
import { join } from 'path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

import { callApiTool, isApiTool } from './api-tools.js';
import { callTool, MAX_SQL_ROWS } from './tools.js';

// Database path
const DEFAULT_DB_PATH = join(homedir(), '.abbacchio', 'logs.db');

// Same default as the API, which writes this file; `~/` means the home directory
const SQLITE_PATH = process.env.SQLITE_PATH;

// HTTP API used by tools that need server-side computation (compare_runs, list_versions, monitor_findings)
const API_URL = (process.env.ABBACCHIO_URL || 'http://localhost:4000').replace(/\/+$/, '');
const API_KEY = process.env.ABBACCHIO_API_KEY || process.env.API_KEY;

const DB_PATH = SQLITE_PATH?.startsWith('~/')
  ? join(homedir(), SQLITE_PATH.slice(2))
  : SQLITE_PATH || DEFAULT_DB_PATH;

// Tool definitions
const tools: Tool[] = [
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

// Server setup
const server = new Server(
  { name: 'abbacchio-otlp', version: '0.3.1' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name } = request.params;
  const args = request.params.arguments ?? {};

  // Tools served by the HTTP API do not need local database access.
  return isApiTool(name)
    ? callApiTool({ url: API_URL, key: API_KEY }, name, args)
    : callTool(DB_PATH, name, args);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Abbacchio OTLP MCP Server started');
  console.error(`Using database: ${DB_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
