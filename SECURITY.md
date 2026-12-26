# Security Guide for Abbacchio

This document describes security features and best practices for deploying Abbacchio in production.

## Overview

The Abbacchio API protects itself with authentication and rate limiting.

## API Security

### Authentication

| Setting                | Use it for                                                                 |
| ---------------------- | -------------------------------------------------------------------------- |
| `ABBACCHIO_AUTH=users` | A server several people use: accounts, roles and one key per app or person |
| `API_KEY`              | A server only programs use: one key that can do everything                 |
| `ALLOW_ANON=true`      | A server only trusted machines can reach                                   |

In production (`NODE_ENV=production`) the server refuses to start without one of them.
Keys go in the `X-API-KEY` header, never in the address. See
[Access](docs/configuration.md#access) for the roles and the setup.

In users mode:

- Passwords and keys are stored hashed, in a file that `/api/sql` cannot read.
- The session cookie is hidden from scripts, sent only over HTTPS, and refused when a page of
  another website sends it.
- One client address has 10 sign-in attempts per minute.
- Every reader sees every channel. Do not log passwords, tokens or personal data.

### CORS Configuration

```bash
# Development only: allow all origins
CORS_ORIGIN=*

# Production: specify allowed origin
CORS_ORIGIN=https://your-dashboard.com
```

Without an explicit CORS_ORIGIN, `bun run dev` and `server.ts` allow any loopback origin (`localhost`, `127.0.0.1`, `[::1]`) on any port, over http or https; the `abbacchio` CLI sets `*`.

### Rate Limiting

Enabled by default. Configure with:

```bash
ENABLE_RATE_LIMIT=true           # Enable/disable (default: true)
RATE_LIMIT_WINDOW=60000          # Window in ms (default: 60s)
RATE_LIMIT_MAX=1000              # Max requests per window (default: 1000)
```

### Proxy Configuration

Proxy headers (`X-Forwarded-For`, `X-Real-IP`) are not trusted by default: every client
behind a proxy then counts as one address.

```bash
TRUST_PROXY=true               # Only behind a proxy
CLIENT_IP_HEADER=X-Real-IP     # The header that proxy always sets itself
```

Set both. With `TRUST_PROXY` alone the server believes the first address of
`X-Forwarded-For`, which a client can forge if the proxy adds to it instead of replacing it,
and so get past the limits.

### Security Headers

The following headers are automatically added in production:

- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `X-XSS-Protection: 1; mode=block`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Content-Security-Policy: default-src 'self'; ...`
- `Strict-Transport-Security: max-age=31536000` (when HTTPS)

### SQL Endpoint Security

The `/api/sql` endpoint allows executing raw SQLite queries against the server database. Because this presents a significant risk for remote code execution or data leakage if abused, it is **disabled by default in production** (`NODE_ENV=production`).

If your use case strictly requires analytical querying via the API in production, you can explicitly opt-in by setting:

```bash
ENABLE_SQL_ENDPOINT=true
```

_Note: Even when enabled, the endpoint restricts queries to `SELECT` and `WITH` statements and attempts to block destructive keywords, but you should still ensure this endpoint is well-protected by authentication._

## Production Deployment Checklist

1. **Set required environment variables:**

   ```bash
   NODE_ENV=production
   ABBACCHIO_AUTH=users
   ABBACCHIO_AUTH_SECRET=<openssl rand -base64 32>
   ABBACCHIO_PUBLIC_URL=https://logs.example.com
   CORS_ORIGIN=https://your-app.example.com   # sites that send logs from the browser
   ```

2. **Deploy behind HTTPS:**
   - Use a reverse proxy (nginx, Cloudflare, etc.)
   - Set `TRUST_PROXY=true` and `CLIENT_IP_HEADER` behind it

3. **Configure rate limits appropriately:**

   ```bash
   RATE_LIMIT_MAX=100              # Adjust based on expected traffic
   ```

4. **Monitor logs:**
   - Watch for 429 (rate limit) responses
   - Watch for 401 (unauthorized) responses

## Example .env File

```bash
# Production settings
NODE_ENV=production
PORT=4000

# Security
ABBACCHIO_AUTH=users
ABBACCHIO_AUTH_SECRET=<openssl rand -base64 32>
ABBACCHIO_PUBLIC_URL=https://logs.example.com
CORS_ORIGIN=https://your-app.example.com
TRUST_PROXY=true
CLIENT_IP_HEADER=X-Real-IP

# Rate limiting
RATE_LIMIT_WINDOW=60000
RATE_LIMIT_MAX=1000

# SQL Endpoint (Disabled by default in production)
# ENABLE_SQL_ENDPOINT=true
```

## Reporting Security Issues

If you discover a security vulnerability, please report it responsibly by contacting the maintainers directly rather than opening a public issue.
