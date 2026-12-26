## Why

A team that wants one shared Abbacchio (staging, CI, remote sandboxes) cannot run it safely today. There is a single `API_KEY` with full power, the dashboard never sends it and stops working when it is set, and without it anyone with the URL can read and delete everything.

## What Changes

- An opt-in **users mode**. Without it, nothing changes: local use needs no account, and `API_KEY` / `ALLOW_ANON` behave as today.
- People sign in to the dashboard with email and password. Public sign-up is closed: an admin creates every account.
- Three roles: **admin** (everything), **reader** (reads every channel, and sends logs if allowed), **app** (only sends; cannot sign in).
- Each person creates and revokes their own API keys. Admins create the keys of apps, see every key's metadata, and can revoke any key.
- Every API route requires a permission (read, write or delete), and an unlisted route is refused.
- Dashboard: sign-in page, forced change of the temporary password, and Users, Apps and My keys pages, in English and Spanish.
- The MCP server can read a remote Abbacchio whatever its storage engine. Today it can only do so with DuckDB; with SQLite it needs the file on the same machine.
- A Dockerfile that runs either storage engine, and a Railway deployment guide.

Not included: the **member** role that reads only its assigned channels (next change), GitHub/Google sign-in, email invitations, and self-service password recovery. Until the member role exists, everyone who can read sees every channel, so separate projects need separate instances.

## Capabilities

### New Capabilities

- `user-access`: turning users mode on, signing in and out, sessions, and what each role may do on each route.
- `user-management`: the first admin, creating, changing and blocking people and apps, and recovering admin access.
- `api-keys`: creating, using, listing, expiring and revoking API keys.
- `mcp-remote-server`: reading a remote Abbacchio from the MCP server with an API key.
- `container-image`: running Abbacchio from a container with its data on a volume.

### Modified Capabilities

None: the project has no specs yet.

## Impact

- **API** (`packages/api`): authentication moves out of `server.ts` into its own module; new `/api/auth/*`, `/api/users` and `/api/keys` routes; `/api/stream` rechecks access while open; `/health` reports the storage engine; `sandbox` and `bench` ignore users mode.
- **Dashboard**: new pages, and one shared place for requests that handles a lost session.
- **MCP**: new `ABBACCHIO_SOURCE` setting.
- **Dependencies**: `better-auth` and `@better-auth/api-key`, bundled into `dist/cli.js`. A complete test bundle with both was 1.6 MB.
- **Data**: a new `auth.db` file, always SQLite and separate from the telemetry store, which stays SQLite or DuckDB + Parquet as configured. No change to existing databases.
- **Transports**: no change; they already accept custom headers.
- **Docs**: `configuration.md`, `api.md`, `claude-code.md`, `SECURITY.md`, a new `deploy-railway.md`, and the `API_KEY` text in `SECURITY.md` that no longer matches the server.
