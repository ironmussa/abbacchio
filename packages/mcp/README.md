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

| Tool              | Description                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| `search_logs`     | Search logs with text query and filters (including trace correlation).                                             |
| `get_trace`       | Get all spans and logs associated with a specific traceId. Use this for root-cause analysis.                       |
| `search_spans`    | Search for spans (traces) by name, channel, or status.                                                             |
| `list_metrics`    | List available metric names and their types.                                                                       |
| `get_metric_data` | Get time-series data for a specific metric.                                                                        |
| `query_sql`       | Execute arbitrary read-only SQL queries on the Abbacchio database. Use this for advanced correlation or reporting. |
| `get_channels`    | List all available log/trace/metric channels.                                                                      |
| `analyze_error`   | Search for logs related to an error message and provide context.                                                   |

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
