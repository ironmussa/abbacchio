# The API and the dashboard, with both storage engines. See docs/deploy-railway.md.
FROM oven/bun:1.5.0-slim AS build

WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile \
  && bun run build:dashboard \
  && bun run build:api

# DuckDB is native, so it cannot be inside dist/cli.js. The version comes from package.json.
WORKDIR /duckdb
RUN echo '{}' > package.json \
  && bun add --exact "@duckdb/node-api@$(bun -p "require('/src/packages/api/package.json').devDependencies['@duckdb/node-api']")"

FROM oven/bun:1.5.0-slim

WORKDIR /app
COPY --from=build /duckdb/node_modules ./node_modules
COPY --from=build /src/packages/api/dist ./dist

# Everything worth keeping is under /data: mount a volume there. There is no VOLUME
# instruction because Railway refuses it, and no USER because its volumes belong to root.
ENV NODE_ENV=production \
  PORT=4000 \
  SQLITE_PATH=/data/logs.db \
  ABBACCHIO_DATA_DIR=/data \
  ABBACCHIO_AUTH_DB=/data/auth.db

EXPOSE 4000

# Without a shell in between, so that SIGTERM reaches the server.
ENTRYPOINT ["bun", "dist/cli.js", "start"]
