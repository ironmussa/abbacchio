# Abbacchio Dashboard

React frontend for the Abbacchio real-time log viewer. Loads logs from the API, receives new ones over SSE, and displays them with filtering and search.

## Getting Started

```bash
# From monorepo root
bun run dev           # Run API (4000) + Dashboard (4001) with hot reload

# Or from this package
npm run dev           # Vite dev server on port 4001
npm run build         # Build for production
npm run preview       # Preview production build
```

## Features

- Real-time log streaming over SSE, with older logs paged in on scroll
- Logs, metrics and traces views
- Full-text search with highlighting, case-sensitive and regex modes
- Filter by level, namespace, and time range
- Ad-hoc SQL queries against the API's log store
- Virtual scrolling for large log volumes
- i18n support (English, Spanish)

## URL Parameters

Pre-configure the dashboard via URL:

```
/?channel=myapp&levels=error,fatal
```

| Parameter                      | Description                                        |
| ------------------------------ | -------------------------------------------------- |
| `channel`                      | Channel to select                                  |
| `paused`                       | `1` starts with live updates paused                |
| `levels`, `namespaces`, `time` | Pre-set filters                                    |
| `q`, `case`, `regex`           | Pre-set search                                     |
| `view`                         | Open a specific view (`logs`, `metrics`, `traces`) |

## Architecture

```
GET /api/logs (newest 1000)    ─┐
GET /api/stream (SSE)          ─┼→ usePolling → bounded logs window → LogViewer → LogRow
GET /api/logs?beforeId= (older) ┘                   (virtual scrolling via @tanstack/react-virtual)
```

### Key Files

| File                           | Purpose                                                                                             |
| ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `src/hooks/usePolling.ts`      | Initial load, SSE stream + reconnect backfill, backward pagination, metrics/traces/channels polling |
| `src/lib/log-window.ts`        | Append/dedupe/cap logic for the in-memory log window                                                |
| `src/hooks/useFilterParams.ts` | Filter state synced to URL params                                                                   |
| `src/components/LogViewer.tsx` | Main UI container                                                                                   |
| `src/components/LogRow.tsx`    | Individual log entry display                                                                        |

## Tech Stack

- **React 18** - UI framework
- **Vite** - Build tool
- **Tailwind CSS** + **Radix UI** - Styling
- **@tanstack/react-virtual** - Virtualized scrolling
- **react-i18next** - Internationalization
