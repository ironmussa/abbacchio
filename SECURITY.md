# Security Guide for Abbacchio

This document describes security features and best practices for deploying Abbacchio in production.

## Overview

The Abbacchio API protects itself with authentication, rate limiting, and connection limits.

## API Security

### Authentication

Set the `API_KEY` environment variable to require authentication:

```bash
API_KEY=your-secure-random-key
```

In production (`NODE_ENV=production`), the API will:

- Require `API_KEY` to be set
- Reject all requests without valid authentication
- Return 503 if `API_KEY` is not configured

**Sending the API key:**

- Header: `X-API-KEY: your-key`
- Query param: `?apiKey=your-key`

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

### Connection Limits

Prevents DoS attacks by limiting connections:

```bash
MAX_CONNECTIONS=1000             # Total max connections
MAX_CONNECTIONS_PER_IP=10        # Max connections per IP address
CONNECTION_TIMEOUT=3600000       # Connection timeout in ms (1 hour)
```

### Proxy Configuration

**IMPORTANT:** Proxy headers (`x-forwarded-for`, `x-real-ip`) are NOT trusted by default.

```bash
# Only enable if behind a trusted reverse proxy
TRUST_PROXY=true
```

Without `TRUST_PROXY=true`:

- Rate limiting uses a hash-based client identifier
- Connection limits use a generic identifier
- IP-based features may be less effective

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
   API_KEY=<generate-secure-random-key>
   CORS_ORIGIN=https://your-domain.com
   ```

2. **Deploy behind HTTPS:**
   - Use a reverse proxy (nginx, Cloudflare, etc.)
   - Set `TRUST_PROXY=true` if using a reverse proxy

3. **Configure rate limits appropriately:**

   ```bash
   RATE_LIMIT_MAX=100              # Adjust based on expected traffic
   MAX_CONNECTIONS_PER_IP=5        # Lower for public deployments
   ```

4. **Monitor logs:**
   - Watch for 429 (rate limit) responses
   - Watch for 401 (unauthorized) responses

## Example .env File

```bash
# Production settings
NODE_ENV=production

# Security
API_KEY=your-secure-api-key-here
CORS_ORIGIN=https://your-dashboard.com
TRUST_PROXY=true

# Rate limiting
RATE_LIMIT_WINDOW=60000
RATE_LIMIT_MAX=100

# Connection limits
MAX_CONNECTIONS=1000
MAX_CONNECTIONS_PER_IP=5
CONNECTION_TIMEOUT=1800000

# Server
PORT=4000

# SQL Endpoint (Disabled by default in production)
# ENABLE_SQL_ENDPOINT=true
```

## Reporting Security Issues

If you discover a security vulnerability, please report it responsibly by contacting the maintainers directly rather than opening a public issue.
