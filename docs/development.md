# Development

## Setup

```bash
# Clone the repo
git clone https://github.com/ironmussa/abbacchio.git
cd abbacchio

# Install dependencies
bun install

# Run in development mode (server + dashboard hot reload)
bun run dev

# Build for production
bun run build

# Start production server
bun run start

# Run tests
bun run test

# Run tests in watch mode
bun run --filter @abbacchio/api test:watch
```

## Linting

```bash
bun run lint                # oxlint + the vendored anti-slop plugin (runs in CI; needs Node >= 22.12)
bunx oxlint --fix           # apply autofixes (e.g. blank-line spacing)
```

Configuration lives in `.oxlintrc.json`. Errors fail CI; warnings do not.

- **Errors**: spacing, chained/widened assertions, conditional empty spreads, `unknown` parameters and returns, and similar rules.
- **Warnings** (`require-safety-comment-for-type-assertion`, `no-known-value-widening`, `no-unsafe-dictionary-type`): this codebase handles arbitrary structured log data, so `Record<string, unknown>` and SQL row casts are often correct. Don't add new warnings in code you write. For a cast that is genuinely safe, put a `// SAFETY: <invariant>` comment right before it.
- **Off**: `no-runtime-typeof`. Runtime `typeof` checks are how the API and transports validate untrusted input.
- **Tests and `scripts/`**: mocking, `unknown` parameters and the typing rules above are relaxed.

When a boundary function really must accept `unknown` (a validator or a serializer), disable the rule on that line and say why:

```ts
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary parser for untrusted request bodies
export function validateLogEntry(log: unknown, maxSize: number) { ... }
```

## Test Log Generator

Generate test logs to populate the dashboard during development:

```bash
bun scripts/js/insert-test-logs-pino.ts [options]
```

**Options:**

| Option      | Short | Default    | Description                      |
| ----------- | ----- | ---------- | -------------------------------- |
| `--count`   | `-c`  | `5`        | Number of logs per channel       |
| `--delay`   | `-d`  | `100`      | Delay between logs in ms         |
| `--name`    | `-n`  | random     | Log name/namespace               |
| `--channel` | `-C`  | 8 built-in | Channel name(s), comma-separated |

**Examples:**

```bash
# Send 5 logs per channel with 100ms delay
bun scripts/js/insert-test-logs-pino.ts

# Send 20 logs per channel with 50ms delay
bun scripts/js/insert-test-logs-pino.ts --count 20 --delay 50

# Send logs with a specific namespace
bun scripts/js/insert-test-logs-pino.ts --name my-service
```

## Releasing

Every package carries the same version and one git tag releases all of them.

### 1. Bump the version

```bash
bun scripts/bump-version.js patch   # or minor, major, or an exact version such as 0.4.0
bun install                         # refreshes bun.lock
```

The script (also available as the `/bump-version` command) writes the version in every package, including `@abbacchio/otlp-core` and the exact core version both transports depend on. `bun scripts/bump-version.js --check` fails when any file disagrees.

### 2. Commit and tag

```bash
git commit -am "chore: release v0.3.2"
git tag v0.3.2
git push origin master v0.3.2
```

### 3. Automated release

The tag runs `.github/workflows/release.yml`. It stops if any package has a version other than the tag, or if the build, lint, format check or tests fail. Then it publishes:

| Package                        | Registry        | Install                                         |
| ------------------------------ | --------------- | ----------------------------------------------- |
| `@abbacchio/otlp-core`         | npm             | Installed with the transports (published first) |
| `@abbacchio/transport`         | npm             | `npm install @abbacchio/transport`              |
| `@abbacchio/browser-transport` | npm             | `npm install @abbacchio/browser-transport`      |
| `@abbacchio/api`               | npm             | `bunx @abbacchio/api`                           |
| `@abbacchio/mcp`               | npm             | `bunx @abbacchio/mcp`                           |
| `abbacchio-transport`          | PyPI            | `pip install abbacchio-transport`               |
| Desktop app                    | GitHub Releases | Download from releases page                     |

A push to `master` without a tag publishes nothing. A version already on a registry is skipped, so a release that failed halfway can be re-run. Running the workflow by hand from the Actions tab is a rehearsal: it builds and packs, and publishes nothing.

### Prerequisites for publishing

Publishing uses trusted publishing: no tokens are stored. Each registry trusts the repository `ironmussa/abbacchio` and the workflow file `release.yml`.

- **npm**: on npmjs.com, add a [trusted publisher](https://docs.npmjs.com/trusted-publishers) to each of the five packages (organization `ironmussa`, repository `abbacchio`, workflow `release.yml`). npm only allows this for a package that already exists, so the workflow falls back to the `NPM_TOKEN` secret for the first version of a new package. Delete the secret once every package has its trusted publisher.
- **PyPI**: configure [Trusted Publishing](https://docs.pypi.org/trusted-publishers/) for `abbacchio-transport` with the same three values.
- **Desktop**: Tauri signing keys configured (optional, for auto-updates)

See `.github/workflows/README.md` for the step-by-step setup and troubleshooting.
