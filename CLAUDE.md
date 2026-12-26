# Abbacchio - Project Guide for Claude Code

## Overview

Abbacchio is a real-time log viewer dashboard with HTTP ingestion. It works with any logging library (Pino, Winston, Bunyan, console) via HTTP transports, and also accepts OTLP/HTTP JSON logs, metrics, and traces. New logs are pushed to the dashboard over SSE and displayed in a searchable, filterable UI.

## Project Structure

This is a **bun workspaces monorepo** with the following packages:

```
packages/
├── api/          # Hono-based HTTP server (Bun runtime, SQLite persistence)
├── dashboard/    # React frontend (Vite + TailwindCSS)
├── transport/    # Node.js transports for Pino, Winston, Bunyan
├── otlp-core/    # OTLP encoding, flow control, HTTP export shared by both transports
├── browser-transport/  # Browser-side transport for sending logs
├── mcp/          # MCP server for Claude Code integration
python/           # Python transport package (PyPI: abbacchio-transport)
```

## Key Commands

```bash
# Development
bun run dev              # Start API + dashboard concurrently
bun run dev:api          # Start only API server
bun run dev:dashboard    # Start only dashboard

# Building
bun run build            # Build all packages
bun run build:api        # Build API only
bun run build:transport  # Build transport only

# Running
bun run start            # Start production API server

# Testing
bun run test             # Run all tests
```

## Architecture

### Log Flow

1. Applications send telemetry over HTTP:
   - Node and browser transports send OTLP JSON to `/v1/logs`, `/v1/metrics`, `/v1/traces`
   - The Python transport (and plain `curl`) POST to `/api/logs` (channel via `X-Channel` or `?channel=`)
2. API server stores logs in SQLite and an in-memory buffer
3. Dashboard loads the newest logs from `GET /api/logs`, receives new ones over SSE (`/api/stream`), and pages older ones with `?beforeId=`

### Key Technologies

- **API**: Hono (lightweight web framework), Bun runtime, SQLite (bun:sqlite)
- **Dashboard**: React 19, Vite, TailwindCSS, shadcn/ui components
- **Transports**: pino-abstract-transport pattern

## Package Publishing

- Main package publishes to npm as `abbacchio`
- API server publishes as `@abbacchio/api` (bundled `dist/cli.js` + `dist/dashboard`, no runtime deps, run with `bunx @abbacchio/api`)
- Transport package publishes as `@abbacchio/transport`
- Shared core publishes as `@abbacchio/otlp-core` (the release publishes it before the transports)
- MCP server publishes as `@abbacchio/mcp`
- Python package publishes to PyPI as `abbacchio-transport`
- Every package carries the same version: `bun scripts/bump-version.js <patch|minor|major|x.y.z>` sets it everywhere, and a `v*` tag runs `.github/workflows/release.yml`, which publishes everything with trusted publishing (no tokens). A push to master publishes nothing

## Important Files

- `packages/api/src/server.ts` - Main API server entry point
- `packages/api/src/cli.ts` - `abbacchio` command (`start`, `sandbox`, `bench`, `monitor`); bundled to `dist/cli.js` by `packages/api/scripts/build.ts`
- `packages/api/src/bench.ts` - `abbacchio bench`: baseline (git worktree) vs working tree perf comparison
- `packages/api/src/monitor/` - `abbacchio monitor chrome` (samples a browser's processes and tabs into the `chrome-monitor` channel; a development server runs it itself, `with-server.ts`, `MONITOR_CHROME=false` to turn off) the rules behind `abbacchio monitor check` / `GET /api/monitor/findings`, and `abbacchio monitor heap` (takes a tab's heap snapshot, or reads a saved one, and stores its summary as `chrome.heap.*`; `heap-capture.ts`, `heap-summary.ts`); see `docs/chrome-monitor.md`
- `packages/api/src/lib/compare.ts` - Run statistics and regression verdicts (`/api/compare`, `bench`)
- `packages/api/src/lib/changes.ts` - What is new or worse against the history (`/api/changes`, MCP `what_changed`)
- `packages/api/src/routes/logs.handlers.ts` - Log ingestion and retrieval handlers
- `packages/api/src/access/` - Who may use the server: open, `API_KEY` or accounts (`ABBACCHIO_AUTH=users`, Better Auth). `permissions.ts` lists the permission of every route: a new route without one is refused
- `packages/api/src/storage/store.ts` - `TelemetryStore`, the interface every storage engine implements (`getStore()` in `index.ts` opens it)
- `packages/api/src/lib/database.ts` - SQLite persistence layer
- `packages/api/src/storage/duckdb/` - the `duckdb-parquet` engine (`ABBACCHIO_STORAGE`): recent days in DuckDB, older ones in Parquet (`archive.ts`). Every engine passes `tests/storage/store-contract.ts`; `@duckdb/node-api` is optional and must only be imported dynamically
- `packages/dashboard/src/App.tsx` - Dashboard main component
- `packages/dashboard/src/hooks/usePolling.ts` - Initial load, SSE stream, pagination, and channel management
- `packages/otlp-core/src/` - OTLP payloads, flow control (intake throttle, buffer caps, 429 backoff) and HTTP export shared by both transports
- `packages/transport/src/client.ts` - Node OTLP client (batching, timers, Node attribute encoding)
- `packages/transport/src/transports/pino.ts` - Pino transport implementation
- `Dockerfile` - Image with the API, the dashboard and both storage engines; see `docs/deploy-railway.md`

## Conventions

- TypeScript throughout (except Python package)
- ESM modules (`"type": "module"`)
- Bun runtime for the API and the MCP server; the published transports target Node.js 18+
- Bun 1.4.6 (canary, `bun upgrade --canary`) or newer runs the whole toolchain: `bun test`, `bun lint` and `bun fmt`
- Test with `bun run test` (every package uses `bun:test`; the browser transport gets its DOM from the happy-dom preload in `src/__tests__/setup.ts`)
- Lint with `bun run lint` (`bun lint`, which reads `.oxlintrc.json`), including the vendored anti-slop rules in `tools/oxlint/anti-slop`; `bun run lint:fix` applies the safe fixes
- Format with `bun run format` (`bun fmt`, which reads `.oxfmtrc.json`), never prettier; CI runs `bun run format:check`
- fallow gates commits and PRs (see AGENTS.md)

<!-- fallow:agent-install v1 claude-import:start -->

@AGENTS.md
<!-- fallow:agent-install v1 claude-import:end -->
