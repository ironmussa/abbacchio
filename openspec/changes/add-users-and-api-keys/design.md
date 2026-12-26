## Context

See proposal.md for the motivation. What shapes the approach:

- Authentication is a few lines in `server.ts` that compare one `X-API-KEY` header. `tests/helpers/test-app.ts` has its own copy, so the tests do not cover the real one.
- The dashboard's live logs use `EventSource`, which cannot send headers: a browser needs a cookie.
- The package ships as one file (`dist/cli.js`) with no runtime dependencies and must create its own tables.
- `/api/sql` accepts free SQL over the telemetry store.
- The MCP server uses HTTP only for DuckDB, and rewrites `LIKE` to `ILIKE`, which SQLite does not have.

Better Auth 1.7.32 was tried outside the repo with Bun 1.5.0 and `bun:sqlite`:

| Checked                                                  | Result                                           |
| -------------------------------------------------------- | ------------------------------------------------ |
| Creating tables from code                                | Works, about 20 ms                               |
| Running from a single bundled file                       | Works, 1.6 MB with everything                    |
| Public sign-up off, accounts created by the server       | Works                                            |
| App account without password                             | Created; cannot sign in                          |
| Per-key permissions                                      | A read key fails a write check                   |
| Sign-in limit by a header we choose                      | Works, separate per address                      |
| Sign-in from another origin                              | 403                                              |
| **Key of a blocked user**                                | **Still valid**: the block must be checked by us |
| **A signed-in user calling the library's own key route** | **Creates a key**, outside our rules             |
| Verifying a key                                          | About 1 ms                                       |

## Goals / Non-Goals

**Goals:**

- One place decides access, used by both the server and the tests.
- Leave room for the member role: every request ends up with a principal that can later carry its channels.

**Non-Goals:**

- Filtering by channel. Free SQL makes it unsafe without more work.
- Running several server instances over one `auth.db`.

## Decisions

### Better Auth for accounts, sessions and keys

Passwords, sessions and key hashing are easy to get subtly wrong, and GitHub or Google sign-in can be added later without a rewrite.
_Alternatives:_ writing it ourselves (less weight, more risk); Cloudflare Access (rejected by the user).

It is loaded with a dynamic `import()` only in users mode, so local use does not pay for it at startup. Versions are pinned exactly.

### No library route is exposed

Our own routes (`/api/auth/me`, `sign-in`, `sign-out`, `password`, `/api/users`, `/api/keys`) apply our rules and then call the library from the server.
_Why:_ mounting its handler would let a person create keys that skip the scope, expiry and app rules, as the test showed. Its answers also carry the session token, which page scripts must not see. The library's admin plugin is not used: a `blocked` field and our own checks cover it with less surface.

### One principal, one table of permissions

A middleware turns the request into `{ kind, userId, role, permissions }` and stores it in the Hono context:

1. `X-API-KEY` present: compare with `API_KEY`, else verify as a user key. A wrong key is a 401 even if there is also a cookie.
2. Otherwise, the session cookie.

Permissions are the role's, narrowed by the key's. A table maps method and route to a permission; anything missing is refused. A test walks the router and fails when a route is not in the table.

The same module serves the three modes (`users`, `API_KEY`, open), and `test-app.ts` uses it.

### Own account fields

Users get `role`, `canWrite`, `blocked` and `mustChangePassword`, none writable by clients. While a password change is pending, the person's keys answer 403 too. Apps are users with role `app`, no password, and an email like `<random>@apps.invalid`, because the library requires one. `.invalid` can never receive mail.

### Short cache with explicit invalidation

A verified key is kept in memory for 10 seconds under its SHA-256, with its owner's state. Any change to a user or key clears the whole cache: there is one process and such changes are rare. The key's own expiry is checked on each hit, and failures are not cached.
_Consequence:_ "last used" can be up to 10 seconds old.

### The live stream rechecks access

Each 15-second ping resolves the credentials again and closes the stream if they no longer allow reading. This covers blocks, revocations, role changes and expired sessions without tracking who owns each stream.

### A separate `auth.db`

| File              | `sqlite`  | `duckdb-parquet`                           |
| ----------------- | --------- | ------------------------------------------ |
| Telemetry         | `logs.db` | `telemetry.duckdb` and `archive/*.parquet` |
| Accounts and keys | `auth.db` | `auth.db`                                  |

Always SQLite, whatever the telemetry engine: accounts are a few small rows read by key and changed one at a time, which is what SQLite is good at and DuckDB is not; `bun:sqlite` is built in, so it adds no dependency; and the authentication library supports it directly. This does not mix engines in the sense `docs/storage-engines-plan.md` rules out: no query spans both files. It lives at `ABBACCHIO_AUTH_DB` (default `~/.abbacchio/auth.db`; `/data/auth.db` in the image). `/api/sql` cannot reach it: SQLite refuses `ATTACH`, and DuckDB may read only its `archive` directory, so the server refuses an `ABBACCHIO_AUTH_DB` inside it. Unlike the telemetry store, it uses `synchronous=NORMAL`, because losing a revocation is worse than losing a log.

### Origin check and client address

Cookie requests that change state must carry an `Origin` equal to `ABBACCHIO_PUBLIC_URL`; outside production, loopback origins are accepted too, for Vite. The cookie is also `SameSite=Lax`.

The sign-in limit reuses the server's own `RateLimiter` and client address, counting an IPv6 /64 as one client; changing a password takes from the same limit. The library's limiter is off, because it reads the address from headers and keeps counting while attempts continue.

`TRUST_PROXY=true` believes the first address of `X-Forwarded-For`, which a client can forge when the proxy appends to it. `CLIENT_IP_HEADER` names the only header to read; Railway documents `X-Real-IP`.

### Cost of a key

Ingesting 100 OTLP logs per request, alternating between an open server and one with an app's key (6,941 requests each, 2026-12-26):

|         | p50    | p95     | mean    |
| ------- | ------ | ------- | ------- |
| Open    | 376 µs | 15.1 ms | 2.13 ms |
| App key | 406 µs | 14.7 ms | 2.07 ms |

A key adds about 30 µs to a request (hash, cache and permission lookup); the mean shows no throughput loss. `bench/load.ts` with `ABBACCHIO_LOAD_USERS=true` gave the same picture with more noise (±19-37% between rounds of one build on a busy machine).

### The image includes DuckDB

`@duckdb/node-api` is optional in the npm package and native, so it stays out of the bundle and the image installs it next to `dist/cli.js`. It adds about 93 MB to the image and is loaded only when that engine is chosen.
_Alternative:_ two images, rejected as more to build and document for little gain.

### Recovery through configuration

`ABBACCHIO_ADMIN_RESET=true` works on any platform where variables can be changed, without a shell or email.

### MCP: an explicit setting

`ABBACCHIO_SOURCE=server` selects HTTP. Switching whenever `ABBACCHIO_URL` is set would break local setups that use it only for comparisons. `/health` reports the engine, and the client rewrites `LIKE` only for DuckDB. The endpoint takes no parameters and its SQLite check refuses words such as `ATTACH` even inside quotes, so the client sends such texts in hexadecimal.

## Risks / Trade-offs

- [A new route is added without a permission] → It is refused, and the router test fails.
- [A leaked browser key can be used to send junk] → App keys only write, can be revoked alone, and the rate limit applies. The guide says so.
- [Readers can run heavy SQL and slow the server] → `/api/sql` stays off in production unless enabled. DuckDB has a time limit; on SQLite an endless query stops the server until a restart, and the guide warns about it.
- [Several apps behind one address share 1,000 requests a minute] → The guide explains `TRUST_PROXY` and `RATE_LIMIT_MAX`.
- [Railway closes HTTP connections after 15 minutes] → The dashboard already reconnects and catches up; checked in the deployment test.
- [Authentication library vulnerabilities] → Pinned versions, few exposed routes, updates in their own change.
- [Telemetry holds personal data or secrets] → The guide says not to send them; every reader sees every channel.

## Migration Plan

1. Release with users mode off by default: existing installations are not affected.
2. To switch a server, set the users mode variables and keep `API_KEY`. Current senders go on working.
3. Create apps and move each sender to its own key, then remove `API_KEY`.

**Rollback:** remove `ABBACCHIO_AUTH`. The server returns to `API_KEY` mode and leaves `auth.db` untouched; telemetry has no schema change. `API_KEY` must be set, or production refuses to start. The dashboard is then unusable again, as it is today with `API_KEY`.
