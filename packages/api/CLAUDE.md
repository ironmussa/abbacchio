# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Abbacchio** is a real-time log viewer with HTTP ingestion supporting multiple logging libraries (Pino, Winston, Bunyan, Console). This is the `@abbacchio/api` package - the Bun-based backend server with SQLite persistence.

## Monorepo Structure

This package is part of a bun workspace:

- `packages/api` - Backend server (Hono framework, Bun runtime) - **you are here**
- `packages/transport` - Client libraries for various loggers
- `packages/dashboard` - React frontend (Vite + Tailwind)

## Common Commands

```bash
# From monorepo root
bun run dev           # Run API + Dashboard with hot reload
bun run build         # Build all packages
bun run start         # Start production server

# From this package (packages/api)
bun run dev           # bun --watch on port 4000
bun run build         # tsc to dist/
bun test              # bun test single run
bun test --watch      # bun test watch mode
```

## Architecture

### Key Design Decisions

1. **Dual Storage**: Every log is written to _both_ an in-memory ring buffer and SQLite in the same request. The buffer is the real-time SSE event bus (`/api/stream`) and a fast poll cache; SQLite is the durable source of truth with TTL + count-based retention, pruned every 30s and disk reclaimed via incremental auto-vacuum. Set `MAX_LOGS_PER_CHANNEL=0` for "disk-only" mode (buffer holds nothing, reads fall back to SQLite, SSE still works). See `docs/configuration.md` for the full rationale.

2. **Channel-Based Isolation**: Logs are namespaced by channel to support multi-app scenarios.

### Core Components

| File                          | Purpose                                                                                             |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/server.ts`               | Entry point, Hono app setup, CORS, optional API key auth                                            |
| `src/access/`                 | Open, `API_KEY` or users mode; `permissions.ts` holds the permission every route needs              |
| `src/lib/log-buffer.ts`       | In-memory ring buffer for log polling                                                               |
| `src/storage/store.ts`        | `TelemetryStore`: what the server asks of a storage engine. Routes, compare and bench use only this |
| `src/lib/changes.ts`          | `GET /api/changes`: new errors and worse spans against the history (MCP `what_changed`)             |
| `src/storage/index.ts`        | `getStore()`: opens the engine (SQLite today)                                                       |
| `src/lib/database.ts`         | SQLite persistence layer (bun:sqlite)                                                               |
| `src/routes/logs.handlers.ts` | Route handlers: ingest, retrieve (cursor pagination), counts, channels, stats, SQL, SSE stream      |
| `src/routes/otlp.handlers.ts` | OTLP/HTTP JSON handlers for logs, metrics, traces                                                   |
| `src/types.ts`                | LogEntry, IncomingLog, LOG_LEVELS definitions                                                       |

### Data Flow

```
Node/browser transport → POST /v1/{logs,metrics,traces} (OTLP JSON) ─┐
Python transport / curl → POST /api/logs ─────────────────────────────┤
                                                                      ↓
                                     LogBuffer.add() + SQLite insert (batched flush)
                                                                      ↓
Dashboard ← GET /api/logs (initial, ?beforeId=) + GET /api/stream (SSE)
```

### Log Entry Structure

```typescript
{
  id: string;           // nanoid
  level: number;        // 10-60 (trace to fatal)
  levelLabel: string;   // trace|debug|info|warn|error|fatal
  time: number;         // Unix timestamp ms
  msg: string;
  namespace?: string;
  channel: string;
  data: Record<string, any>;
}
```

## Testing

Tests are in `tests/` using `bun:test`:

- `tests/setup.ts` resets LogBuffer and database between tests
- `tests/helpers/` contains test app factory and fixtures
- `tests/storage/store-contract.ts` is what every storage engine must pass; a new engine calls `describeStoreContract` from its own test file
- Pattern: use `createTestApp()` for isolated instances

Run a single test file:

```bash
bun test tests/api/logs-ingest.test.ts
```

## Environment Variables

```
PORT=4000
API_KEY=<optional>            # Enables X-API-KEY header auth
ABBACCHIO_AUTH=users          # Accounts, roles and API keys instead (docs/configuration.md#access)
CORS_ORIGIN=*

# In-memory buffer
MAX_LOGS_PER_CHANNEL=5000     # 0 = disk-only mode

# SQLite storage / retention
SQLITE_PATH=~/.abbacchio/logs.db  # shared with the MCP server; :memory: for ephemeral RAM DB
SQLITE_MAX_LOGS=100000        # logs kept per channel (0 = unlimited)
SQLITE_MAX_METRICS=           # metric points per channel (unset = SQLITE_MAX_LOGS)
SQLITE_MAX_TRACES=            # spans per channel (unset = SQLITE_MAX_LOGS)
SQLITE_TTL_MS=0               # time-based retention in ms (0 = off)
SQLITE_CACHE_SIZE=-64000      # KiB when negative; lower to reduce RAM
SQLITE_MMAP_SIZE=268435456    # bytes (0 disables mmap)
```

See `docs/configuration.md` for the full variable reference and storage design rationale.
