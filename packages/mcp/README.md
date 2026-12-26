# @abbacchio/mcp

MCP (Model Context Protocol) server for Abbacchio, enabling Claude Code to search and analyze your logs.

## Requirements

- **[Bun](https://bun.sh) 1.1+** - The server runs on Bun and reads the database with `bun:sqlite`
- **Abbacchio API** - The MCP server reads the SQLite database the API writes
- **Claude Code** - The CLI tool from Anthropic

## Installation

```bash
bun add -g @abbacchio/mcp
# or run it without installing, with bunx
```

## Setup

Add to your Claude Code configuration (`~/.claude/settings.json`):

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

## Available Tools

| Tool               | Description                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `what_changed`     | What is new or worse in the recent telemetry compared with the history before it (HTTP API)                  |
| `search_logs`      | Search logs with text query and filters                                                                      |
| `get_trace`        | All spans and logs for a traceId                                                                             |
| `search_spans`     | Search spans by name, channel or error status                                                                |
| `list_metrics`     | List metric names and types                                                                                  |
| `get_metric_data`  | Data points of one metric                                                                                    |
| `query_sql`        | Read-only SQL against the database                                                                           |
| `get_channels`     | List log, trace and metric channels                                                                          |
| `analyze_error`    | Analyze an error message and find related logs                                                               |
| `list_versions`    | `service.version` values seen per channel (HTTP API)                                                         |
| `compare_runs`     | Compare a span or metric between two versions or runs and report regressions (HTTP API)                      |
| `monitor_findings` | What the browser monitor's recent samples say is wrong: memory spikes, growth, a busy main thread (HTTP API) |

Most tools read the SQLite database at `SQLITE_PATH` (default `~/.abbacchio/logs.db`). To use the database written by the API server, point `SQLITE_PATH` at the server's database file. `what_changed`, `list_versions`, `compare_runs` and `monitor_findings` call the API server instead: set `ABBACCHIO_URL` (default `http://localhost:4000`) and, if needed, `ABBACCHIO_API_KEY`.

When the API uses the `duckdb-parquet` storage, set `ABBACCHIO_STORAGE=duckdb-parquet` here too: every tool then calls the API server, whose SQL endpoint must be enabled.

To read a server on another machine, set `ABBACCHIO_SOURCE=server`, `ABBACCHIO_URL` and `ABBACCHIO_API_KEY` (a key with read permission). The server needs `ENABLE_SQL_ENDPOINT=true` in production.

## How It Works

1. The Abbacchio API stores logs in `~/.abbacchio/logs.db` (or `SQLITE_PATH`)
2. This MCP server reads that same file read-only (WAL mode); set the same `SQLITE_PATH` for both if you change it
3. Claude Code queries the MCP server to search your logs

## Usage

Paste an error into Claude Code:

```
I'm seeing this error:
TypeError: Cannot read property 'user' of undefined
```

Claude Code will automatically use the `analyze_error` tool to search your logs.

## Documentation

See [Claude Code Integration](../../docs/claude-code.md) for full documentation.
