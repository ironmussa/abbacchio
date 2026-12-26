## 1. Access control base

- [x] 1.1 Create a branch, record current `bun run test`, lint and typecheck results, and verify the baseline is green or its failures are listed
  - Baseline: 695 tests pass, lint and format clean. `tsc --noEmit` fails only in `transport` and `browser-transport` (some of it because `otlp-core` is not built yet)
- [x] 1.2 Move authentication from `server.ts` into an access module (principal, route permission table, `API_KEY` and open modes), use it in `tests/helpers/test-app.ts`, and verify `auth.test.ts` passes against the real code
- [x] 1.3 Add a test that walks the router and fails for any `/api` or `/v1` route without a permission; verify it fails when an entry is removed
- [x] 1.4 Parse and validate the users mode settings and turn the mode off in `sandbox` and `bench`; verify with tests for each refused configuration and both commands

## 2. Accounts and sessions

- [x] 2.1 Add pinned `better-auth` and `@better-auth/api-key`, loaded dynamically, with `auth.db`, migrations at startup and the own account fields; verify a test creates and reopens the file, that no file appears with the mode off, and that a path inside the DuckDB archive is refused
- [x] 2.2 Add the auth routes with the sign-in limit and client address; verify tests for equal 401 answers, 429 on the eleventh attempt, a forged address header, and 404 for sign-up and the library's key and admin routes
- [x] 2.3 Resolve principals from session cookies, with the origin check; verify tests for 401, foreign origin 403 and `API_KEY` still working
- [x] 2.4 Add password change and the pending-change restriction; verify tests that other routes answer 403 until it is done and that other sessions close
- [x] 2.5 Create the first admin and support `ABBACCHIO_ADMIN_RESET`; verify tests for first start, restart, missing variables and reset

## 3. Users, apps and keys

- [x] 3.1 Add `/api/users` routes for people and apps, including temporary passwords and last-admin protection; verify a test per scenario in `specs/user-management`
- [x] 3.2 Add `/api/keys` routes with scopes, expiry and ownership rules; verify a test per scenario in `specs/api-keys`
- [x] 3.3 Authenticate `X-API-KEY` with the short cache and its invalidation; verify tests for blocked owner, reduced role, revocation, expiry during a cache hit, and 900 requests in a minute
- [x] 3.4 Recheck access on each `/api/stream` ping; verify a test that a blocked person's stream closes
- [x] 3.5 Test every role against every route from the permission table and verify the results match `specs/user-access`
- [x] 3.6 Run the users mode API tests with both storage engines, including changing engine over the same `auth.db` and trying to read it through `/api/sql`; verify both pass
- [x] 3.7 Compare ingestion with and without a user key using `packages/api/bench/load.ts`; verify the numbers are recorded and any throughput loss above 5% is explained

## 4. Dashboard

- [x] 4.1 Route every request through one helper that handles 401 and the pending password change, and stop `EventSource` retries when signed out; verify unit tests and that the dashboard still works with the mode off
- [x] 4.2 Add the sign-in and change-password pages, returning to the requested view; verify in the browser with a filtered URL
- [x] 4.3 Add My keys, with one-time display and copy, scopes and expiry; verify in the browser by creating, using and revoking a key
- [x] 4.4 Add Users and Apps for admins; verify in the browser by creating, blocking and deleting one of each
- [x] 4.5 Hide actions the role lacks and add English and Spanish texts; verify as admin and reader in both languages, with keyboard only and on a narrow screen

## 5. MCP

- [x] 5.1 Report the storage engine in `/health`, add `ABBACCHIO_SOURCE=server`, and rewrite `LIKE` only for DuckDB; verify the search tool against real SQLite and DuckDB servers, and that the default source is unchanged
- [x] 5.2 Explain 401, 403 and disabled SQL in tool errors; verify tests that the messages name the setting and never contain the key

## 6. Container and documentation

- [ ] 6.1 Add a multi-stage `Dockerfile` and `.dockerignore` with a pinned Bun version, `@duckdb/node-api` and `/data` defaults for both engines; verify with each engine by building it, starting it with and without access control, replacing it over the same volume, and stopping it with SIGTERM after sending logs
      _Pending: `docker build` itself, because there is no Docker on the development machine. Its steps were run by hand in a clean folder and the result passed every check above with both engines._
- [x] 6.2 Write `docs/deploy-railway.md`: volume, choosing the storage engine, HTTPS domain, `TRUST_PROXY`, retention limits, `ENABLE_SQL_ENDPOINT`, `CORS_ORIGIN` for browser apps, scheduled backups, first admin, moving off `API_KEY`, and one instance per project; verify every variable named exists in the code
- [x] 6.3 Update `configuration.md`, `api.md`, `claude-code.md`, `transports.md`, `SECURITY.md`, `.env.example` and `CLAUDE.md`, correcting the outdated `API_KEY` text; verify the documented commands run

## 7. Final checks

- [x] 7.1 Run tests, lint, format check, typecheck, build and `fallow audit --base master`; verify all pass
      _`tsc --noEmit` still reports the error `browser-transport` had before this change (`src/network.ts`). fallow answers `warn`: complexity, no gate failure._
- [x] 7.2 Run the built `dist/cli.js` outside the repo in users mode and go through first admin, reader, app key, remote MCP search and revocation; verify each works and record the bundle size before and after
      _`dist/cli.js`: 326 KB before, 1,995 KB after._
- [x] 7.3 Run a security review of the branch and verify no high-severity finding is left open
      _Fixed: bodies without a size limit before sign-in, a blocked admin finishing a held request, a session from the old password during a change, and stream slots lost to HEAD. Documented: endless SQL on SQLite, keys that outlive a password reset._
- [ ] 7.4 With the user's approval, deploy to a Railway test project; verify the dashboard recovers after the 15-minute connection limit, data survives a redeployment, and client addresses are told apart
