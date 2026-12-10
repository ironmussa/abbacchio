/**
 * The `abbacchio monitor` commands: `chrome`, `check` and `heap`. Reading the
 * flags is kept apart from running the command, so the flags can be tested
 * without a browser or a server.
 */

import { rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join, resolve } from 'path';
import { parseArgs, type ParseArgsConfig } from 'util';

import { postMonitorPoints, runChromeMonitor, type MonitorDestination } from './chrome-monitor.js';
import { pageLabel } from './chrome-pages.js';
import { captureHeapSnapshot, heapPoints, readHeapSnapshot } from './heap-capture.js';
import { formatHeapSummary, summarizeHeapSnapshot, type HeapSummary } from './heap-summary.js';

/** Reports a mistake in the command line and ends the process. */
export type Fail = (message: string) => never;

type Environment = Record<string, string | undefined>;

function parseFlags<const T extends NonNullable<ParseArgsConfig['options']>>(
  args: string[],
  options: T,
  fail: Fail,
) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

function positiveInt(raw: string | undefined, flag: string, fallback: number, fail: Fail): number {
  if (raw === undefined) return fallback;

  if (!/^\d+$/.test(raw) || Number(raw) < 1) fail(`${flag} must be a positive integer`);

  return Number(raw);
}

function checkCdpPort(raw: string | undefined, fail: Fail): void {
  if (raw === undefined) return;

  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535)
    fail(`invalid --cdp-port "${raw}"`);
}

/** The Abbacchio a monitor command writes to or reads from. */
export function monitorDestination(
  values: { url?: string; channel?: string },
  fail: Fail,
  env: Environment = process.env,
): MonitorDestination {
  const url = (values.url ?? env.ABBACCHIO_URL ?? 'http://localhost:4000').replace(/\/+$/, '');

  if (!/^https?:\/\//.test(url)) fail(`--url must start with http:// or https://`);

  return {
    url,
    channel: values.channel ?? 'chrome-monitor',
    apiKey: env.ABBACCHIO_API_KEY,
  };
}

export interface ChromeCommand {
  destination: MonitorDestination;
  intervalMs: number;
  processName: string;
  /** As typed, already checked to be a port. */
  cdpPort?: string;
  countAnimations: boolean;
  profile: boolean;
  quiet: boolean;
}

export function parseChromeCommand(
  args: string[],
  fail: Fail,
  env: Environment = process.env,
): ChromeCommand {
  const values = parseFlags(
    args,
    {
      url: { type: 'string' },
      channel: { type: 'string' },
      interval: { type: 'string' },
      process: { type: 'string' },
      'cdp-port': { type: 'string' },
      'no-animations': { type: 'boolean', default: false },
      profile: { type: 'boolean', default: false },
      quiet: { type: 'boolean', short: 'q', default: false },
    },
    fail,
  );

  const cdpPort = values['cdp-port'];

  checkCdpPort(cdpPort, fail);

  if (values.profile && cdpPort === undefined)
    fail('--profile needs --cdp-port: a profile is taken through the debugging port');

  const processName = values.process ?? 'chrome';

  if (!/^[\w .-]+$/.test(processName)) fail(`invalid --process "${processName}"`);

  return {
    destination: monitorDestination(values, fail, env),
    intervalMs: positiveInt(values.interval, '--interval', 30, fail) * 1000,
    processName,
    cdpPort,
    countAnimations: !values['no-animations'],
    profile: values.profile,
    quiet: values.quiet,
  };
}

/** What `monitor chrome` says it is about to do. */
export function chromeBanner(command: ChromeCommand): string {
  const { destination, cdpPort } = command;

  return (
    `Sampling "${command.processName}" every ${command.intervalMs / 1000}s into ${destination.url} (channel ${destination.channel})` +
    (cdpPort === undefined
      ? '; process memory only (no --cdp-port)'
      : `; tabs through port ${cdpPort}`) +
    (command.profile ? ', with a CPU profile of each tab' : '')
  );
}

/** A cycle with a problem is always shown; a clean one only when not quiet. */
function reportCycle(line: string, quiet: boolean): void {
  if (line.includes('  (')) console.error(line);
  else if (!quiet) console.log(line);
}

async function monitorChrome(args: string[], fail: Fail): Promise<void> {
  const command = parseChromeCommand(args, fail);
  const controller = new AbortController();

  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());

  if (!command.quiet) console.log(chromeBanner(command));

  await runChromeMonitor({
    ...command.destination,
    intervalMs: command.intervalMs,
    processName: command.processName,
    cdpPort: command.cdpPort === undefined ? undefined : Number(command.cdpPort),
    countAnimations: command.countAnimations,
    profile: command.profile,
    signal: controller.signal,
    report: (line) => reportCycle(line, command.quiet),
  });
}

export interface CheckCommand {
  destination: MonitorDestination;
  windowMinutes: number;
  json: boolean;
}

export function parseCheckCommand(
  args: string[],
  fail: Fail,
  env: Environment = process.env,
): CheckCommand {
  const values = parseFlags(
    args,
    {
      url: { type: 'string' },
      channel: { type: 'string' },
      window: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    fail,
  );

  return {
    destination: monitorDestination(values, fail, env),
    windowMinutes: positiveInt(values.window, '--window', 30, fail),
    json: values.json,
  };
}

/** The server's `/api/monitor/findings` answer, as far as the command reads it. */
export interface CheckReport {
  samples: number;
  truncated: boolean;
  coverage?: { tabs?: boolean; profiles?: boolean };
  findings: Array<{ rule: string; message: string; details?: string[] }>;
}

function findingLines(report: CheckReport, windowMinutes: number): string[] {
  if (report.findings.length === 0) {
    return [`Nothing found in ${report.samples} samples of the last ${windowMinutes} minutes.`];
  }

  const lines = [
    `${report.findings.length} finding(s) in ${report.samples} samples of the last ${windowMinutes} minutes:`,
  ];

  for (const finding of report.findings) {
    lines.push(`  [${finding.rule}] ${finding.message}`);

    for (const detail of finding.details ?? []) lines.push(`      ${detail}`);
  }

  return lines;
}

/** Nothing found where nothing was read is not a clean result: say what was not read. */
function coverageLines(coverage: CheckReport['coverage']): string[] {
  if (!coverage) return [];

  if (!coverage.tabs) {
    return [
      "No tab was sampled, so no main-thread rule had anything to read: the monitor needs the browser's" +
        ' debugging port (--cdp-port, or MONITOR_CHROME_CDP_PORT for the one the server runs).',
    ];
  }

  if (!coverage.profiles) {
    return [
      'No CPU profile was taken, so a blocked main thread would not be found: run the monitor with' +
        ' --profile (or MONITOR_CHROME_PROFILE=true).',
    ];
  }

  return [];
}

/** The lines `monitor check` prints when it is not asked for JSON. */
export function formatCheckReport(
  report: CheckReport,
  channel: string,
  windowMinutes: number,
): string[] {
  if (report.samples === 0) {
    return [
      `No samples in channel "${channel}" in the last ${windowMinutes} minutes. Is "abbacchio monitor chrome" running?`,
    ];
  }

  return [...findingLines(report, windowMinutes), ...coverageLines(report.coverage)];
}

/** 0 nothing found, 1 findings, 3 no samples in the window. */
export function checkExitCode(report: CheckReport): number {
  if (report.samples === 0) return 3;

  return report.findings.length > 0 ? 1 : 0;
}

async function fetchFindings(command: CheckCommand): Promise<Response | null> {
  const { destination } = command;

  const query = new URLSearchParams({
    channel: destination.channel,
    windowMinutes: String(command.windowMinutes),
  });

  const headers: Record<string, string> = destination.apiKey
    ? { 'X-API-KEY': destination.apiKey }
    : {};

  return fetch(`${destination.url}/api/monitor/findings?${query}`, { headers }).catch(() => null);
}

async function monitorCheck(args: string[], fail: Fail): Promise<void> {
  const command = parseCheckCommand(args, fail);
  const { destination } = command;
  const response = await fetchFindings(command);

  if (!response?.ok) {
    console.error(
      `abbacchio monitor check: ${destination.url} ${response ? `answered ${response.status}` : 'is not reachable'}`,
    );
    process.exit(2);
  }

  // SAFETY: the response is this server's own /api/monitor/findings answer.
  const report = (await response.json()) as CheckReport;

  const lines = command.json
    ? [JSON.stringify(report, null, 2)]
    : formatCheckReport(report, destination.channel, command.windowMinutes);

  for (const line of lines) console.log(line);

  process.exit(checkExitCode(report));
}

export interface HeapCommand {
  destination: MonitorDestination;
  /** As typed, already checked to be a port. Absent when a saved file is read. */
  cdpPort?: string;
  page?: string;
  file?: string;
  keep?: string;
  store: boolean;
  json: boolean;
}

export function parseHeapCommand(
  args: string[],
  fail: Fail,
  env: Environment = process.env,
): HeapCommand {
  const values = parseFlags(
    args,
    {
      url: { type: 'string' },
      channel: { type: 'string' },
      'cdp-port': { type: 'string' },
      page: { type: 'string' },
      file: { type: 'string' },
      keep: { type: 'string' },
      'no-store': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    fail,
  );

  const cdpPort = values['cdp-port'];

  if ((cdpPort === undefined) === (values.file === undefined))
    fail('monitor heap needs either --cdp-port <n> or --file <path>');

  checkCdpPort(cdpPort, fail);

  if (values.file !== undefined && (values.keep !== undefined || values.page !== undefined)) {
    fail('--keep and --page apply to a snapshot taken with --cdp-port');
  }

  return {
    destination: monitorDestination(values, fail, env),
    cdpPort,
    page: values.page,
    file: values.file,
    keep: values.keep,
    store: !values['no-store'],
    json: values.json,
  };
}

/** The file read: the saved one, or where the snapshot about to be taken goes. */
export function heapSnapshotPath(command: HeapCommand, nowMs: number): string {
  if (command.file !== undefined) return resolve(command.file);

  return resolve(command.keep ?? join(tmpdir(), `abbacchio-heap-${nowMs}.heapsnapshot`));
}

/** Takes the snapshot when one is asked for. Returns the name the summary goes by. */
async function heapPage(command: HeapCommand, path: string): Promise<string> {
  // A saved file is named by its file name alone: the folder says where a person keeps things.
  if (command.file !== undefined) return basename(path);

  if (!command.json) console.error('Taking the snapshot. The tab is frozen until it is done.');

  return pageLabel((await captureHeapSnapshot(Number(command.cdpPort), command.page, path)).url);
}

async function storeHeapSummary(
  command: HeapCommand,
  summary: HeapSummary,
  page: string,
): Promise<void> {
  if (!command.store) return;

  try {
    await postMonitorPoints(command.destination, heapPoints(summary, page));
  } catch (err) {
    console.error(
      `abbacchio monitor heap: summary not stored: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function summarizeHeap(command: HeapCommand, path: string): Promise<void> {
  const taken = command.file === undefined;
  const page = await heapPage(command, path);
  const summary = summarizeHeapSnapshot(await readHeapSnapshot(path));

  console.log(
    command.json ? JSON.stringify({ page, ...summary }, null, 2) : formatHeapSummary(summary, page),
  );

  await storeHeapSummary(command, summary, page);

  if (taken && command.keep !== undefined && !command.json)
    console.error(`Snapshot kept at ${path}`);
}

async function monitorHeap(args: string[], fail: Fail): Promise<void> {
  const command = parseHeapCommand(args, fail);
  const path = heapSnapshotPath(command, Date.now());

  try {
    await summarizeHeap(command, path);
  } catch (err) {
    console.error(`abbacchio monitor heap: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  } finally {
    // The file is as large as the heap and holds the page's data: keep it only when asked.
    if (command.file === undefined && command.keep === undefined) rmSync(path, { force: true });
  }
}

const COMMANDS = new Map<string, (args: string[], fail: Fail) => Promise<void>>([
  ['chrome', monitorChrome],
  ['check', monitorCheck],
  ['heap', monitorHeap],
]);

/** Runs `abbacchio monitor <what> [options]`. */
export async function runMonitorCommand(args: string[], fail: Fail): Promise<void> {
  const [what, ...rest] = args;
  const command = COMMANDS.get(what ?? '');

  if (!command) fail('monitor needs "chrome", "check" or "heap"');

  await command(rest, fail);
}
