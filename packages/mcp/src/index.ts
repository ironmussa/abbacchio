#!/usr/bin/env bun
/**
 * Abbacchio MCP Server
 *
 * Enables Claude Code to search and analyze logs, metrics, and traces stored by Abbacchio.
 * Reads from the SQLite database (default ~/.abbacchio/logs.db or SQLITE_PATH), or
 * from the server at ABBACCHIO_URL when ABBACCHIO_SOURCE=server or
 * ABBACCHIO_STORAGE=duckdb-parquet.
 */

import { homedir } from 'os';
import { join } from 'path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { callApiTool, isApiTool } from './api-tools.js';
import { tools } from './definitions.js';
import { ServerSource, SqliteSource } from './source.js';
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

const API = { url: API_URL, key: API_KEY };

function openSource() {
  // A server on another machine: it says what it stores in.
  if (process.env.ABBACCHIO_SOURCE === 'server') return new ServerSource(API);

  // The same setting as the server's: only the server can open its DuckDB file.
  if (process.env.ABBACCHIO_STORAGE === 'duckdb-parquet') {
    return new ServerSource(API, 'duckdb-parquet');
  }

  return new SqliteSource(DB_PATH);
}

const source = openSource();

// Server setup
const server = new Server(
  { name: 'abbacchio-otlp', version: '0.4.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name } = request.params;
  const args = request.params.arguments ?? {};

  // Tools served by the HTTP API do not need local database access.
  return isApiTool(name) ? callApiTool(API, name, args) : callTool(source, name, args);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Abbacchio OTLP MCP Server started');
  console.error(
    source instanceof ServerSource ? `Reading from ${API_URL}` : `Using database: ${DB_PATH}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
