#!/usr/bin/env bun
/**
 * Abbacchio command line.
 *
 *   abbacchio [start]          Start the server, configured by environment variables.
 *   abbacchio sandbox [opts]   Throwaway instance for agents, CI and sandboxes.
 *   abbacchio monitor chrome   Sample a running browser into Abbacchio.
 *   abbacchio monitor check    Report what those samples say is wrong.
 *
 * The server reads its configuration from process.env when it is imported,
 * so every default is applied *before* the dynamic import below.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { parseArgs } from 'util';

// Replaced by the build (scripts/build.ts); absent when the source runs unbundled.
declare const ABBACCHIO_VERSION: string;

const VERSION = typeof ABBACCHIO_VERSION === 'undefined' ? 'dev' : ABBACCHIO_VERSION;

const HELP = `Abbacchio ${VERSION} — real-time logs, metrics and traces over HTTP/OTLP

Usage:
  abbacchio [start]           Start the server (configured by environment variables)
  abbacchio sandbox [options] Throwaway instance for agents, CI and sandboxes:
                              anonymous access, no rate limit, SQL endpoint on,
                              database wiped on every start
  abbacchio bench [options]   Run a command against a baseline and the working tree,
                              compare every span and exit 1 on a regression
  abbacchio monitor chrome [options]
                              Sample a running browser from outside the page
                              (process memory, per-tab counters) into Abbacchio
  abbacchio monitor check [options]
                              Report what the monitor's samples say is wrong
  abbacchio monitor heap [options]
                              Take a heap snapshot of one tab and summarize it
  abbacchio --help | --version

Sandbox options:
  -p, --port <n>        Port to listen on (default: $PORT or 4000)
      --db <path>       SQLite file, or :memory: (default: <tmpdir>/abbacchio-sandbox-<port>.db)
      --keep            Keep data between restarts (do not wipe the database)
      --env-file <path> Write "export ..." lines for the program under test
  -q, --quiet           Only print errors

Bench options:
      --run <cmd>       Command that exercises the program (required). It gets
                        OTEL_EXPORTER_OTLP_ENDPOINT and service.version set
      --baseline <ref>  Git ref for the baseline, run in a temporary worktree
                        (default: HEAD; "none" to skip)
      --against <file>  Use stats saved with --save as the baseline instead
      --save <file>     Save the candidate's stats (to use later with --against)
      --setup <cmd>     Run once in each checkout first (e.g. "bun install")
      --runs <n>        Rounds: run each build n times, interleaved, to measure
                        run-to-run noise (default: 3)
      --span <name>     Only compare these spans (repeatable; default: all)
      --metric <name>   Also compare this metric (repeatable)
      --stat <s>        mean|p50|p90|p95|p99|max (default: p95)
      --threshold <pct> Change that counts as real (default: 10)
      --direction <d>   For metrics: lower|higher is better (default: lower)
      --min-samples <n> Observations needed per build (default: 5)
      --settle <ms>     Wait after the last run for exporters to flush (default: 1500)
      --format <f>      text|json|markdown (default: text)
      --json            Same as --format json
  Exit codes: 0 ok, 1 regression, 2 error, 3 not enough data

Monitor options (both commands):
      --url <url>       Abbacchio to write to / read from (default: $ABBACCHIO_URL
                        or http://localhost:4000). The key comes from $ABBACCHIO_API_KEY
      --channel <name>  Channel of the samples (default: chrome-monitor)
Monitor chrome options:
      --interval <s>    Seconds between samples (default: 30)
      --process <name>  Browser executable without extension (default: chrome)
      --cdp-port <n>    The browser's --remote-debugging-port. Adds per-tab
                        counters: heap, DOM nodes, main-thread load. Without it
                        only process memory is sampled
      --no-animations   Do not count running animations (it evaluates one
                        expression in each tab)
      --profile         Keep each tab's CPU profiler on and store its longest
                        main-thread block with the functions it went to. Needs
                        --cdp-port; slows the tabs a little
  -q, --quiet           Only print errors
Monitor heap options:
      --cdp-port <n>    The browser's --remote-debugging-port. The tab freezes
                        while the snapshot is taken (seconds to minutes)
      --page <text>     Part of the tab's address, when more than one is open
      --file <path>     Summarize a .heapsnapshot saved from DevTools instead
      --keep <path>     Keep the snapshot file there (default: deleted)
      --no-store        Print the summary without storing its numbers
      --json            Print the summary as JSON
Monitor check options:
      --window <min>    Minutes of samples to read (default: 30)
      --json            Print the findings as JSON
  Exit codes: 0 nothing found, 1 findings, 2 error, 3 no samples in the window

Environment variables always win over sandbox defaults; flags win over both.
See https://github.com/ironmussa/abbacchio/blob/master/docs/configuration.md
`;

/** Set an env var unless the caller already chose a value. */
function setDefault(key: string, value: string): void {
  if (process.env[key] === undefined) process.env[key] = value;
}

function fail(message: string): never {
  console.error(`abbacchio: ${message}\n\nRun "abbacchio --help" for usage.`);
  process.exit(2);
}

async function startServer(): Promise<{ port: number; dashboard: boolean }> {
  const mod = await import('./server.js');

  return { port: mod.server.port ?? Number(process.env.PORT), dashboard: mod.shouldServeDashboard };
}

async function sandbox(args: string[]): Promise<void> {
  let values;

  try {
    ({ values } = parseArgs({
      args,
      options: {
        port: { type: 'string', short: 'p' },
        db: { type: 'string' },
        keep: { type: 'boolean', default: false },
        'env-file': { type: 'string' },
        quiet: { type: 'boolean', short: 'q', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  if (values.port !== undefined) {
    if (!/^\d+$/.test(values.port) || Number(values.port) > 65535)
      fail(`invalid port "${values.port}"`);

    process.env.PORT = values.port;
  }

  setDefault('PORT', '4000');
  const port = process.env.PORT ?? '4000';

  // Only wipe a database the sandbox chose itself (or was handed with --db):
  // a SQLITE_PATH inherited from the shell may be someone's real data.
  const inheritedDb = values.db === undefined && process.env.SQLITE_PATH !== undefined;

  if (values.db !== undefined)
    process.env.SQLITE_PATH = values.db === ':memory:' ? values.db : resolve(values.db);

  setDefault('SQLITE_PATH', join(tmpdir(), `abbacchio-sandbox-${port}.db`));

  if (values.keep || inheritedDb) process.env.SQLITE_EPHEMERAL = 'false';

  setDefault('SQLITE_EPHEMERAL', 'true');
  setDefault('NODE_ENV', 'production'); // serve the bundled dashboard, production logging
  setDefault('ALLOW_ANON', 'true');
  setDefault('ENABLE_RATE_LIMIT', 'false'); // load tests would otherwise hit 429s
  setDefault('ENABLE_SQL_ENDPOINT', 'true');
  setDefault('CORS_ORIGIN', '*'); // browser apps on any local port
  process.env.ABBACCHIO_QUIET = 'true';

  if (process.env.SQLITE_PATH !== ':memory:') {
    mkdirSync(dirname(process.env.SQLITE_PATH ?? '.'), { recursive: true });
  }

  const { port: actualPort, dashboard } = await startServer();
  const url = `http://localhost:${actualPort}`;

  const health = await fetch(`${url}/health`).catch(() => null);

  if (!health?.ok) fail(`server did not become healthy at ${url}/health`);

  const exports = [
    `export ABBACCHIO_URL=${url}`,
    `export OTEL_EXPORTER_OTLP_ENDPOINT=${url}`,
    'export OTEL_EXPORTER_OTLP_PROTOCOL=http/json',
  ];

  if (values['env-file']) {
    const envFile = resolve(values['env-file']);

    mkdirSync(dirname(envFile), { recursive: true });
    writeFileSync(envFile, `${exports.join('\n')}\n`);
  }

  if (values.quiet) return;

  const wiped =
    process.env.SQLITE_EPHEMERAL === 'true'
      ? ' (wiped on every start)'
      : inheritedDb
        ? ' (from $SQLITE_PATH, kept; pass --db to use a throwaway file)'
        : '';

  console.log(`Abbacchio sandbox ready: ${url}

  API:        ${url}/api   (OTLP: ${url}/v1/{logs,metrics,traces})
  Dashboard:  ${dashboard ? url : 'not bundled'}
  Database:   ${process.env.SQLITE_PATH}${wiped}
  Compare:    ${url}/api/compare?source=span&name=<span>&baselineVersion=<a>&candidateVersion=<b>

Point the program under test at it, tagging each build with service.version:
  ${exports.join('\n  ')}
  export OTEL_RESOURCE_ATTRIBUTES="service.version=$(git rev-parse --short HEAD)"
${values['env-file'] ? `\n(written to ${resolve(values['env-file'])})\n` : ''}`);
}

function parsePositiveInt(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;

  if (!/^\d+$/.test(raw) || Number(raw) < 1) fail(`${flag} must be a positive integer`);

  return Number(raw);
}

async function benchCommand(args: string[]): Promise<void> {
  let values;

  try {
    ({ values } = parseArgs({
      args,
      options: {
        run: { type: 'string' },
        baseline: { type: 'string' },
        against: { type: 'string' },
        save: { type: 'string' },
        setup: { type: 'string' },
        runs: { type: 'string' },
        span: { type: 'string', multiple: true },
        metric: { type: 'string', multiple: true },
        stat: { type: 'string' },
        threshold: { type: 'string' },
        direction: { type: 'string' },
        'min-samples': { type: 'string' },
        settle: { type: 'string' },
        json: { type: 'boolean', default: false },
        format: { type: 'string' },
        port: { type: 'string', short: 'p' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const { bench, formatReport, formatMarkdown, BenchError, EXIT_ERROR } =
    await import('./bench.js');

  const format = values.json ? 'json' : (values.format ?? 'text');

  if (format !== 'text' && format !== 'json' && format !== 'markdown')
    fail('--format must be text, json or markdown');
  const { isCompareDirection, isCompareStat } = await import('./lib/compare.js');

  if (!values.run) fail('bench needs --run "<command>"');

  const stat = values.stat ?? 'p95';

  if (!isCompareStat(stat)) fail(`--stat must be one of mean, p50, p90, p95, p99, max`);

  const direction = values.direction ?? 'lower';

  if (!isCompareDirection(direction)) fail('--direction must be "lower" or "higher"');

  const thresholdPct = values.threshold === undefined ? 10 : Number(values.threshold);

  if (!Number.isFinite(thresholdPct) || thresholdPct < 0) fail('--threshold must be a number >= 0');

  const settle = values.settle === undefined ? 1500 : Number(values.settle);

  if (!Number.isFinite(settle) || settle < 0)
    fail('--settle must be a number of milliseconds >= 0');

  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535)) {
    fail(`invalid port "${values.port}"`);
  }

  const baselineRef = values.against ? undefined : (values.baseline ?? 'HEAD');

  if (values.against && values.baseline) fail('use either --baseline or --against, not both');

  // Snapshot the caller's environment for the program under test before
  // configuring the private in-process server below.
  const callerEnv = { ...process.env };

  process.env.PORT = values.port ?? '0'; // 0 = any free port
  process.env.SQLITE_PATH = ':memory:';
  process.env.SQLITE_EPHEMERAL = 'false';
  process.env.ALLOW_ANON = 'true';
  process.env.ENABLE_RATE_LIMIT = 'false';
  process.env.ABBACCHIO_QUIET = 'true';
  delete process.env.API_KEY;

  const { port } = await startServer();
  const url = `http://localhost:${port}`;

  let code = EXIT_ERROR;

  try {
    const report = await bench({
      run: values.run,
      setup: values.setup,
      baselineRef: baselineRef === 'none' ? undefined : baselineRef,
      against: values.against,
      save: values.save,
      runs: parsePositiveInt(values.runs, '--runs', 3),
      spans: values.span,
      metrics: values.metric ?? [],
      stat,
      thresholdPct,
      direction,
      minSamples: parsePositiveInt(values['min-samples'], '--min-samples', 5),
      settleMs: settle,
      json: format === 'json',
      cwd: process.cwd(),
      url,
      env: callerEnv,
    });

    const output =
      format === 'json'
        ? JSON.stringify(report, null, 2)
        : format === 'markdown'
          ? formatMarkdown(report)
          : formatReport(report);

    console.log(output);
    code = report.exitCode;
  } catch (err) {
    if (!(err instanceof BenchError)) throw err;

    console.error(`abbacchio bench: ${err.message}`);
  }

  process.exit(code);
}

function monitorTarget(values: { url?: string; channel?: string }): {
  url: string;
  channel: string;
  apiKey?: string;
} {
  const url = (values.url ?? process.env.ABBACCHIO_URL ?? 'http://localhost:4000').replace(
    /\/+$/,
    '',
  );

  if (!/^https?:\/\//.test(url)) fail(`--url must start with http:// or https://`);

  return {
    url,
    channel: values.channel ?? 'chrome-monitor',
    apiKey: process.env.ABBACCHIO_API_KEY,
  };
}

async function monitorChrome(args: string[]): Promise<void> {
  let values;

  try {
    ({ values } = parseArgs({
      args,
      options: {
        url: { type: 'string' },
        channel: { type: 'string' },
        interval: { type: 'string' },
        process: { type: 'string' },
        'cdp-port': { type: 'string' },
        'no-animations': { type: 'boolean', default: false },
        profile: { type: 'boolean', default: false },
        quiet: { type: 'boolean', short: 'q', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const cdpPort = values['cdp-port'];

  if (
    cdpPort !== undefined &&
    (!/^\d+$/.test(cdpPort) || Number(cdpPort) < 1 || Number(cdpPort) > 65535)
  ) {
    fail(`invalid --cdp-port "${cdpPort}"`);
  }

  if (values.profile && cdpPort === undefined)
    fail('--profile needs --cdp-port: a profile is taken through the debugging port');

  const processName = values.process ?? 'chrome';

  if (!/^[\w .-]+$/.test(processName)) fail(`invalid --process "${processName}"`);

  const target = monitorTarget(values);
  const intervalMs = parsePositiveInt(values.interval, '--interval', 30) * 1000;
  const controller = new AbortController();

  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());

  const { runChromeMonitor } = await import('./monitor/chrome-monitor.js');

  if (!values.quiet) {
    console.log(
      `Sampling "${processName}" every ${intervalMs / 1000}s into ${target.url} (channel ${target.channel})` +
        (cdpPort === undefined
          ? '; process memory only (no --cdp-port)'
          : `; tabs through port ${cdpPort}`) +
        (values.profile ? ', with a CPU profile of each tab' : ''),
    );
  }

  await runChromeMonitor({
    ...target,
    intervalMs,
    processName,
    cdpPort: cdpPort === undefined ? undefined : Number(cdpPort),
    countAnimations: !values['no-animations'],
    profile: values.profile,
    signal: controller.signal,
    report: (line) => {
      // A cycle with a problem is always shown; a clean one only when not quiet.
      if (line.includes('  (')) console.error(line);
      else if (!values.quiet) console.log(line);
    },
  });
}

async function monitorCheck(args: string[]): Promise<void> {
  let values;

  try {
    ({ values } = parseArgs({
      args,
      options: {
        url: { type: 'string' },
        channel: { type: 'string' },
        window: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const target = monitorTarget(values);
  const windowMinutes = parsePositiveInt(values.window, '--window', 30);

  const query = new URLSearchParams({
    channel: target.channel,
    windowMinutes: String(windowMinutes),
  });

  const headers: Record<string, string> = target.apiKey ? { 'X-API-KEY': target.apiKey } : {};

  const response = await fetch(`${target.url}/api/monitor/findings?${query}`, { headers }).catch(
    () => null,
  );

  if (!response?.ok) {
    console.error(
      `abbacchio monitor check: ${target.url} ${response ? `answered ${response.status}` : 'is not reachable'}`,
    );
    process.exit(2);
  }

  // SAFETY: the response is this server's own /api/monitor/findings answer.
  const report = (await response.json()) as {
    samples: number;
    truncated: boolean;
    coverage?: { tabs?: boolean; profiles?: boolean };
    findings: Array<{ rule: string; message: string; details?: string[] }>;
  };

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.samples === 0) {
    console.log(
      `No samples in channel "${target.channel}" in the last ${windowMinutes} minutes. Is "abbacchio monitor chrome" running?`,
    );
  } else {
    if (report.findings.length === 0) {
      console.log(
        `Nothing found in ${report.samples} samples of the last ${windowMinutes} minutes.`,
      );
    } else {
      console.log(
        `${report.findings.length} finding(s) in ${report.samples} samples of the last ${windowMinutes} minutes:`,
      );

      for (const finding of report.findings) {
        console.log(`  [${finding.rule}] ${finding.message}`);

        for (const detail of finding.details ?? []) console.log(`      ${detail}`);
      }
    }

    // Nothing found where nothing was read is not a clean result: say what was not read.
    if (report.coverage && !report.coverage.tabs) {
      console.log(
        "No tab was sampled, so no main-thread rule had anything to read: the monitor needs the browser's" +
          ' debugging port (--cdp-port, or MONITOR_CHROME_CDP_PORT for the one the server runs).',
      );
    } else if (report.coverage && !report.coverage.profiles) {
      console.log(
        'No CPU profile was taken, so a blocked main thread would not be found: run the monitor with' +
          ' --profile (or MONITOR_CHROME_PROFILE=true).',
      );
    }
  }

  process.exit(report.samples === 0 ? 3 : report.findings.length > 0 ? 1 : 0);
}

async function monitorHeap(args: string[]): Promise<void> {
  let values;

  try {
    ({ values } = parseArgs({
      args,
      options: {
        url: { type: 'string' },
        channel: { type: 'string' },
        'cdp-port': { type: 'string' },
        page: { type: 'string' },
        file: { type: 'string' },
        keep: { type: 'string' },
        'no-store': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const cdpPort = values['cdp-port'];

  if ((cdpPort === undefined) === (values.file === undefined))
    fail('monitor heap needs either --cdp-port <n> or --file <path>');

  if (
    cdpPort !== undefined &&
    (!/^\d+$/.test(cdpPort) || Number(cdpPort) < 1 || Number(cdpPort) > 65535)
  ) {
    fail(`invalid --cdp-port "${cdpPort}"`);
  }

  if (values.file !== undefined && (values.keep !== undefined || values.page !== undefined)) {
    fail('--keep and --page apply to a snapshot taken with --cdp-port');
  }

  const destination = monitorTarget(values);

  const { captureHeapSnapshot, heapPoints, readHeapSnapshot } =
    await import('./monitor/heap-capture.js');

  const { formatHeapSummary, summarizeHeapSnapshot } = await import('./monitor/heap-summary.js');
  const { pageLabel } = await import('./monitor/chrome-pages.js');
  const { postMonitorPoints } = await import('./monitor/chrome-monitor.js');
  const { rmSync } = await import('fs');

  const taken = values.file === undefined;

  const path =
    values.file !== undefined
      ? resolve(values.file)
      : resolve(values.keep ?? join(tmpdir(), `abbacchio-heap-${Date.now()}.heapsnapshot`));

  try {
    // A saved file is named by its file name alone: the folder says where a person keeps things.
    let page = basename(path);

    if (taken) {
      if (!values.json) console.error('Taking the snapshot. The tab is frozen until it is done.');

      page = pageLabel((await captureHeapSnapshot(Number(cdpPort), values.page, path)).url);
    }

    const summary = summarizeHeapSnapshot(await readHeapSnapshot(path));

    console.log(
      values.json
        ? JSON.stringify({ page, ...summary }, null, 2)
        : formatHeapSummary(summary, page),
    );

    if (!values['no-store']) {
      try {
        await postMonitorPoints(destination, heapPoints(summary, page));
      } catch (err) {
        console.error(
          `abbacchio monitor heap: summary not stored: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (taken && values.keep !== undefined && !values.json)
      console.error(`Snapshot kept at ${path}`);
  } catch (err) {
    console.error(`abbacchio monitor heap: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  } finally {
    // The file is as large as the heap and holds the page's data: keep it only when asked.
    if (taken && values.keep === undefined) rmSync(path, { force: true });
  }
}

async function monitorCommand(args: string[]): Promise<void> {
  const [what, ...rest] = args;

  if (what === 'chrome') return monitorChrome(rest);

  if (what === 'check') return monitorCheck(rest);

  if (what === 'heap') return monitorHeap(rest);

  fail('monitor needs "chrome", "check" or "heap"');
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case 'start':
      if (rest.length > 0)
        fail(`"start" takes no arguments; configure it with environment variables`);

      await startServer();
      break;
    case 'sandbox':
      await sandbox(rest);
      break;
    case 'bench':
      await benchCommand(rest);
      break;
    case 'monitor':
      await monitorCommand(rest);
      break;
    case '-h':
    case '--help':
    case 'help':
      console.log(HELP);
      break;
    case '-v':
    case '--version':
      console.log(VERSION);
      break;
    default:
      fail(`unknown command "${command}"`);
  }
}

await main();
