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
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { callApiTool, isApiTool } from './api-tools.js';
import { tools } from './definitions.js';
import { callTool } from './tools.js';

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
