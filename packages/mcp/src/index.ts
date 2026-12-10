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

import { callTool, MAX_SQL_ROWS } from './tools.js';

// Database path
const DEFAULT_DB_PATH = join(homedir(), '.abbacchio', 'logs.db');

// Same default as the API, which writes this file; `~/` means the home directory
const SQLITE_PATH = process.env.SQLITE_PATH;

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

server.setRequestHandler(CallToolRequestSchema, async (request) =>
  callTool(DB_PATH, request.params.name, request.params.arguments ?? {}),
);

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
