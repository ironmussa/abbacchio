# Deploy on Railway

Runs one shared Abbacchio for a team, from the `Dockerfile` of this repository: people sign
in to the dashboard, and each app and MCP server has its own key.

Run **one server per project**, with one volume. Railway does not allow replicas on a service with
a volume, and only one server can use the data.

## 1. Create the service

1. Create a project from this GitHub repository. Railway finds the `Dockerfile`.
2. Add a volume to the service, mounted at **`/data`**. Without it, every deployment starts empty.
3. Under **Networking**, generate a domain, or add yours. It is served over HTTPS.
4. Set the healthcheck path to **`/health`**.

## 2. Set the variables

| Variable                              | Value                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------- |
| `ABBACCHIO_AUTH`                      | `users`                                                                   |
| `ABBACCHIO_AUTH_SECRET`               | The output of `openssl rand -base64 32`                                   |
| `ABBACCHIO_PUBLIC_URL`                | `https://` and the domain of step 1                                       |
| `ABBACCHIO_ADMIN_EMAIL`               | Your email                                                                |
| `ABBACCHIO_ADMIN_PASSWORD`            | A temporary password of 12 characters or more                             |
| `TRUST_PROXY`                         | `true`                                                                    |
| `CLIENT_IP_HEADER`                    | `X-Real-IP`, the header Railway documents for the client's address        |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `30`. Railway gives 0 seconds by default, and the last logs could be lost |
| `ENABLE_SQL_ENDPOINT`                 | `true` if people will connect Claude Code (see below)                     |
| `CORS_ORIGIN`                         | The sites that send logs from the browser, separated by commas            |

The image already sets `NODE_ENV`, `SQLITE_PATH`, `ABBACCHIO_DATA_DIR` and `ABBACCHIO_AUTH_DB`,
all under `/data`. Railway sets `PORT`.

Without `TRUST_PROXY`, everybody behind Railway's proxy counts as one address and shares one
limit of 1,000 requests a minute. Raise `RATE_LIMIT_MAX` if many apps send from the same address.

### Storage engine

|                           | SQLite (default)                                 | DuckDB + Parquet                                    |
| ------------------------- | ------------------------------------------------ | --------------------------------------------------- |
| Turn it on                | nothing                                          | `ABBACCHIO_STORAGE=duckdb-parquet`                  |
| Good for                  | Days of logs, quick searches                     | Months of logs in little disk                       |
| Keep it inside the volume | `SQLITE_MAX_LOGS` (per channel), `SQLITE_TTL_MS` | `ABBACCHIO_ARCHIVE_MAX_BYTES`, **20 GB by default** |

Set the limit below the size of the volume: a full volume stops the server from storing. People and
keys are in `/data/auth.db` with both engines. Changing the engine later does not move the logs. See
[Configuration](configuration.md#duckdb--parquet).

### SQL queries

`ENABLE_SQL_ENDPOINT=true` lets everybody who can read run `SELECT` queries. The MCP server needs it.
**On SQLite, one endless query stops the whole server until you restart it**: turn this on only if you
trust everybody who can read. DuckDB stops a query after a time limit.

## 3. First admin

1. Deploy, open the domain and sign in with the email and the temporary password.
2. Choose a new password. The variable stops working for signing in, so remove
   `ABBACCHIO_ADMIN_PASSWORD`.
3. Under **Users**, add the others and send each one their temporary password.
4. Under **Apps**, add each program that sends logs and create its key.

If the only admin forgets the password, set `ABBACCHIO_ADMIN_PASSWORD` and
`ABBACCHIO_ADMIN_RESET=true`, deploy, sign in, and remove both.

## 4. Connect the apps

On Node.js:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://logs.example.com
OTEL_EXPORTER_OTLP_HEADERS=X-API-KEY=<key of the app>
```

Use `https://`. Railway redirects `http://` and the logs are lost on the way.

Check a key by hand:

```bash
curl -X POST "https://logs.example.com/api/logs?channel=test" \
  -H "Content-Type: application/json" \
  -H "X-API-KEY: <key of the app>" \
  -d '{"level":30,"msg":"Hello from Railway"}'
```

For other languages and the browser, see [Transports](transports.md#sending-a-key). For Claude Code,
each person creates a read key under **My keys** and follows
[A server on another machine](claude-code.md#a-server-on-another-machine).

**Every reader sees every channel.** Do not send passwords, tokens or personal data.

## 5. Backups

In the volume's **Backups** tab, turn on a schedule: Railway starts with none. A backup holds the logs, the
people and the keys. Restoring one also restores the people and keys of that day: check that no key
or person you removed since is back.

## Moving from `API_KEY`

1. Add the variables of step 2 and **keep `API_KEY`**: what already sends logs goes on working.
2. Create an app and a key for each sender, and change them one by one. **Apps** shows when each key was last used.
3. Remove `API_KEY`.

To go back, remove `ABBACCHIO_AUTH` and make sure `API_KEY` is set. The people and keys stay in `auth.db`.

## What to expect

- **A deployment stops the server for a moment**, and the logs sent in it are lost: Railway does
  not run two copies on one volume, and the transports only send again after a 429.
- **The live view reconnects by itself.** Railway closes connections after 15 minutes, and the
  dashboard then loads what it missed.

## The image outside Railway

```bash
docker build -t abbacchio .
docker run -p 4000:4000 -v abbacchio:/data --stop-timeout 30 \
  -e ABBACCHIO_AUTH=users \
  -e ABBACCHIO_AUTH_SECRET="$(openssl rand -base64 32)" \
  -e ABBACCHIO_PUBLIC_URL=http://localhost:4000 \
  -e ABBACCHIO_ADMIN_EMAIL=you@example.com \
  -e ABBACCHIO_ADMIN_PASSWORD=change-me-please \
  abbacchio
```

Keep the same `ABBACCHIO_AUTH_SECRET` between runs, or everybody has to sign in again.
