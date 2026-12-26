# Claude Code Integration

Abbacchio includes an MCP (Model Context Protocol) server that enables [Claude Code](https://claude.ai/code) to query your logs directly. When you encounter an error, paste it into Claude Code and it can automatically search your logs for context, correlate events across services, and help debug issues.

## Requirements

- **Abbacchio API** - The MCP server reads the SQLite database the API writes
- **[Bun](https://bun.sh) 1.1+** - The MCP server runs on Bun
- **Claude Code** - The CLI tool from Anthropic

## How It Works

```
Your App → Abbacchio API → SQLite (~/.abbacchio/logs.db)
                                       ↑
                           MCP Server (reads the same file)
                                       ↑
                                  Claude Code
```

1. Logs flow from your app to the Abbacchio API
2. The API stores them in SQLite at `~/.abbacchio/logs.db` (override with `SQLITE_PATH`)
3. The MCP server opens the same file read-only (WAL mode allows concurrent access)
4. Claude Code queries the MCP server to search and analyze your logs

If you set `SQLITE_PATH` for the API, set the same value for the MCP server.

With the [`duckdb-parquet` storage](configuration.md#duckdb--parquet), set `ABBACCHIO_STORAGE=duckdb-parquet` for the MCP server too. It then reads through the API at `ABBACCHIO_URL`, which must be running with the SQL endpoint enabled.

### A server on another machine

Set `ABBACCHIO_SOURCE=server` and every tool reads from the server at `ABBACCHIO_URL`, whatever it stores in:

```json
{
  "mcpServers": {
    "abbacchio": {
      "command": "bunx",
      "args": ["@abbacchio/mcp"],
      "env": {
        "ABBACCHIO_SOURCE": "server",
        "ABBACCHIO_URL": "https://logs.example.com",
        "ABBACCHIO_API_KEY": "<your key>"
      }
    }
  }
}
```

- Create the key in the dashboard under **My keys**, with only the read permission. Do not commit it.
- The server needs `ENABLE_SQL_ENDPOINT=true` when it runs in production.
- `ABBACCHIO_URL` alone does not change where logs are read from: without `ABBACCHIO_SOURCE` the tools keep reading the local file.

## Setup

### 1. Run the API

```bash
bun run dev:api
```

### 2. Configure Claude Code

Add the Abbacchio MCP server to your Claude Code configuration:

**~/.claude/settings.json** (or project-level `.claude/settings.json`):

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

Or if you've installed it globally:

```json
{
  "mcpServers": {
    "abbacchio": {
      "command": "abbacchio-mcp"
    }
  }
}
```

### 3. Restart Claude Code

After updating the configuration, restart Claude Code to load the MCP server.

## Available Tools

The MCP server exposes these tools to Claude Code:

### `search_logs`

Search logs with text query and filters.

```
Parameters:
- query: Text to search in messages and data
- channel: Filter by channel/app name
- level: Minimum level (trace, debug, info, warn, error, fatal)
- from: Start timestamp (Unix ms)
- to: End timestamp (Unix ms)
- limit: Max results (default 50)
```

### `get_recent_errors`

Get recent error and fatal logs quickly.

```
Parameters:
- channel: Filter by channel/app name
- limit: Max results (default 20)
- minutes: Look back period (default 60)
```

### `get_logs_around_time`

Get logs from all channels around a specific timestamp. Useful for correlating events across services.

```
Parameters:
- timestamp: Center timestamp (Unix ms) [required]
- window: Time window in ms (default 5000)
- limit: Max results (default 100)
```

### `get_channels`

List all available log channels with statistics.

### `get_log_stats`

Get statistics about stored logs (counts by level, time range).

```
Parameters:
- channel: Filter by channel/app name
```

### `analyze_error`

Given an error message, search for related logs and provide context.

```
Parameters:
- error: The error message to analyze [required]
- channel: Filter by channel/app name
```

### `what_changed`

What is new or worse in the last minutes compared with the days before: errors never seen, errors more frequent than usual, spans and time metrics that got slower, and spans that started to fail. It also reports pauses of the interface of 200 ms or more, old or new, with the action near them. The place to start when something looks wrong, or to check a change after running it. It calls the HTTP API (`ABBACCHIO_URL`). See [GET /api/changes](api.md#get-apichanges) for the rules.

```
Parameters:
- windowMinutes: The recent period to judge (default 60)
- baselineDays: Days of history to compare with (default 7)
- channel: Filter by channel/app name
- limit: Max findings (default 20)
```

### `list_versions` and `compare_runs`

Compare a span or metric between two builds (selected by `service.version`, channel or time range) and get a regression verdict. These two tools call the Abbacchio HTTP API rather than the database, so set `ABBACCHIO_URL` (default `http://localhost:4000`) and `ABBACCHIO_API_KEY` if the server needs one. See [Comparing Versions](performance-comparison.md).

### `monitor_findings`

Reports what the browser monitor found in its recent samples: a process above a memory limit, a memory spike, a low point that keeps climbing, a tab whose main thread stays busy (with its running animations by name), or a frame that blocked a tab (with the functions of its CPU profile, when the monitor runs with `--profile`). The answer's `coverage` says whether tabs and long frames were sampled at all. It needs `abbacchio monitor chrome` running and calls the HTTP API (`ABBACCHIO_URL`). See [Browser Monitor](chrome-monitor.md).

### Using the API server's database (sandboxes, CI)

Point the MCP server at the database the API server writes:

```json
{
  "mcpServers": {
    "abbacchio": {
      "command": "npx",
      "args": ["@abbacchio/mcp"],
      "env": {
        "SQLITE_PATH": "/path/to/abbacchio/data/logs.db",
        "ABBACCHIO_URL": "http://localhost:4000"
      }
    }
  }
}
```

## Usage Examples

### Debugging a Browser Error

1. See an error in your browser console
2. Copy the error message
3. Paste into Claude Code:

```
I'm seeing this error in my browser:
TypeError: Cannot read property 'user' of undefined
    at UserProfile.render (UserProfile.tsx:42)
```

Claude Code will automatically use the `analyze_error` tool to search your logs for related events.

### Investigating a Slow Request

```
The /api/users endpoint is taking 5 seconds. Here's the request ID: abc123
Can you find what happened in the logs?
```

### Correlating Frontend and Backend

```
Users are reporting a "Payment failed" error around 2:30 PM today.
Can you find the related backend logs?
```

## Skills

The repository ships two [agent skills](https://code.claude.com/docs/en/skills) in `skills/`. They work in any project that sends telemetry to Abbacchio, with or without the MCP server: they query the API's `POST /api/sql` endpoint.

| Skill                       | What it does                                                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instrument-with-abbacchio` | Makes an app send its data: takes an inventory, wires one logger and one telemetry client per process, adds the signals with units and checks that they arrive.                        |
| `abbacchio-query`           | Reads the data: the schema, the SQL endpoint, the MCP tools and query recipes for logs, traces and metrics. It never changes code.                                                     |
| `find-problems`             | Checks the data for each type of problem (errors, frozen screens, slow operations, repeated work, memory, noisy logs, blind spots) and says found, clear or no data. Read-only.        |
| `improve-from-telemetry`    | Turns the data into code changes: ranks the errors, slow spans, noisy logs, what metrics add up to and the callers that poll, finds the code, fixes the cause and verifies the result. |

Install them in a project with the [`skills`](https://github.com/vercel-labs/skills) CLI:

```bash
npx skills add ironmussa/abbacchio --skill instrument-with-abbacchio --skill abbacchio-query --skill find-problems --skill improve-from-telemetry
```

Run the same command again to update them. Each skill brings its own script (`inventory.ts`, `sql.ts`, `triage.ts`), so the project does not need a clone of this repository. The scripts need [Bun](https://bun.sh) and a running API (`bunx @abbacchio/api`); set `ABBACCHIO_URL` when it is not on `http://localhost:4000`.

Then ask in plain words: "show the errors of the last hour", "how long does `db.query` take", "fix the errors in the logs", "check for regressions".

## Database Location

The SQLite database is stored at:

- **macOS/Linux**: `~/.abbacchio/logs.db`
- **Windows**: `%USERPROFILE%\.abbacchio\logs.db`

The database uses WAL (Write-Ahead Logging) mode, allowing the MCP server to read while the API writes.

## Troubleshooting

### "Database not found"

The MCP server returns this when `~/.abbacchio/logs.db` (or `SQLITE_PATH`) doesn't exist. Ensure:

1. The API has started at least once (it creates the file)
2. The API and the MCP server use the same `SQLITE_PATH`, if you set one

### The server refused the key, or has SQL turned off

The error names the setting to fix: `ABBACCHIO_API_KEY` in the MCP server, or `ENABLE_SQL_ENDPOINT=true` in the Abbacchio server.

### "No results found"

- Check that logs are flowing to the API
- Verify the channel name matches
- Expand the time range or remove filters

### MCP Server Not Loading

1. Check Claude Code logs for errors
2. Verify the command path is correct
3. Try running `bunx @abbacchio/mcp` directly to see if it starts (the server needs [Bun](https://bun.sh) 1.1+)
