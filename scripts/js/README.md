# JavaScript Test Scripts

Test scripts for generating logs using various Node.js logging libraries.

## Prerequisites

From the repo root:

```bash
# Install all dependencies (includes pino, winston, bunyan)
bun install

# Build the transport package
bun run build:transport
```

## Usage

```bash
# Pino
bun scripts/js/insert-test-logs-pino.ts [options]

# Winston
bun scripts/js/insert-test-logs-winston.ts [options]

# Bunyan
bun scripts/js/insert-test-logs-bunyan.ts [options]
```

## Testing npm Package

To test the `@abbacchio/transport` package directly from npm (without using the local build):

```bash
# Test with Pino
bun scripts/js/test-npm-package-pino.ts [options]

# Test with Winston
bun scripts/js/test-npm-package-winston.ts [options]

# Test with Bunyan
bun scripts/js/test-npm-package-bunyan.ts [options]
```

These scripts import the published package, so install it first, globally or in any directory:

```bash
npm install -g @abbacchio/transport pino winston bunyan
```

They accept the same [options](#options) as the scripts above. The default channel is `npm-test` (Pino), `npm-test-winston` (Winston) or `npm-test-bunyan` (Bunyan).

### npm Package Test Examples

```bash
# Test with Pino
bun scripts/js/test-npm-package-pino.ts

# Test with Bunyan and more logs
bun scripts/js/test-npm-package-bunyan.ts --count 20

# Test with a custom channel
bun scripts/js/test-npm-package-pino.ts --channel my-test-channel
```

## Options

| Option      | Short | Default                | Description                      |
| ----------- | ----- | ---------------------- | -------------------------------- |
| `--count`   | `-c`  | 5                      | Number of logs per channel       |
| `--delay`   | `-d`  | 100                    | Delay between logs in ms         |
| `--name`    | `-n`  | random                 | Log name/namespace               |
| `--channel` | `-C`  | optimus,bumblebee,jazz | Channel name(s), comma-separated |

## Examples

```bash
# Send 10 logs per channel with 50ms delay
bun scripts/js/insert-test-logs-pino.ts --count 10 --delay 50

# Send to a single channel
bun scripts/js/insert-test-logs-winston.ts -c 20 -C myapp

# Send with a specific namespace
bun scripts/js/insert-test-logs-bunyan.ts --name auth --channel app1,app2
```

## Environment Variables

| Variable  | Default                 | Description               |
| --------- | ----------------------- | ------------------------- |
| `API_URL` | `http://localhost:4000` | Abbacchio server base URL |
