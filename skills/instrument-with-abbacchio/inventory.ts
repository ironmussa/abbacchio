#!/usr/bin/env bun
/**
 * What an app sends to Abbacchio today, and where it does not.
 *
 *   bun inventory.ts              # the app in the current directory
 *   bun inventory.ts path/to/app
 *   bun inventory.ts --json
 *
 * Reads the code (packages, logging libraries, telemetry modules, stray
 * console output) and, when Abbacchio is reachable, what arrived in the last
 * 24 hours per channel. Read-only.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ENDPOINT = process.env.ABBACCHIO_URL || process.env.OTLP_ENDPOINT || 'http://localhost:4000';

/** Directories never walked: dependencies, builds, caches. */
const SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'vendor',
]);

/** Dependencies that are a logging library or a telemetry SDK. */
const NODE_LOGGERS = [
  'pino',
  'winston',
  'bunyan',
  'log4js',
  'loglevel',
  'consola',
  'signale',
  'debug',
];

const PY_LOGGERS = ['loguru', 'structlog', 'abbacchio-transport', 'opentelemetry'];

/** Imports that mark a file as a logger or telemetry module. */
const TELEMETRY_MARKERS = [
  /from ['"]@abbacchio\//,
  /require\(['"]@abbacchio\//,
  /from ['"]@opentelemetry\//,
  /^\s*(from|import) (abbacchio_transport|opentelemetry)\b/m,
];

const JS_FILE = /\.(c|m)?(j|t)sx?$/;
const PY_FILE = /\.py$/;
const JS_STRAY = /\bconsole\.(log|info|warn|error|debug|trace)\(/g;
const PY_STRAY = /^\s*print\(/gm;

export interface PackageReport {
  dir: string;
  name: string;
  language: 'node' | 'python';
  loggers: string[];
  abbacchio: string[];
  telemetryFiles: string[];
  /** Stray output in the app's own code. */
  stray: number;
  strayFiles: { file: string; count: number }[];
  /** Stray output in scripts, CLIs, benchmarks and examples, where printing is often the point. */
  toolingStray: number;
}

/** A test, a story or a fixture: stray output there is expected. */
export function isTestPath(path: string): boolean {
  return (
    /(^|\/)(__tests__|tests?|e2e|fixtures?|__mocks__)\//.test(path) ||
    /\.(test|spec|stories)\.[^/]+$/.test(path) ||
    /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(path)
  );
}

/** Scripts, CLIs, benchmarks and examples: printing to the console is often their job. */
export function isToolingPath(path: string): boolean {
  return /(^|\/)(scripts?|bin|cli|tools?|benchmarks?|examples?|\.claude|\.agents)\//.test(path);
}

/** Stray output lines in one source file. */
export function countStray(path: string, text: string): number {
  const pattern = PY_FILE.test(path) ? PY_STRAY : JS_STRAY;

  return [...text.matchAll(pattern)].length;
}

/** The package a file belongs to: the deepest package directory that contains it. */
export function ownerOf(file: string, packageDirs: readonly string[]): string | null {
  let owner: string | null = null;

  for (const dir of packageDirs) {
    const inside = file === dir || file.startsWith(`${dir}/`);

    if (inside && (owner === null || dir.length > owner.length)) owner = dir;
  }

  return owner;
}

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(entry)) continue;
    const path = join(dir, entry);
    const stat = statSync(path, { throwIfNoEntry: false });

    if (!stat) continue;

    if (stat.isDirectory()) walk(path, files);
    else files.push(path);
  }

  return files;
}

interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readText = (path: string) => readFileSync(path, 'utf8');

function nodePackage(
  dir: string,
): Omit<PackageReport, 'telemetryFiles' | 'stray' | 'strayFiles' | 'toolingStray'> {
  // SAFETY: a package.json is a JSON object; the fields read here are optional.
  const manifest = JSON.parse(readText(join(dir, 'package.json'))) as PackageJson;
  const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });

  return {
    dir,
    name: manifest.name ?? dir,
    language: 'node',
    loggers: deps.filter((dep) => NODE_LOGGERS.includes(dep) || dep.startsWith('@opentelemetry/')),
    abbacchio: deps.filter((dep) => dep.startsWith('@abbacchio/')),
  };
}

function pythonPackage(
  dir: string,
  manifestFile: string,
): Omit<PackageReport, 'telemetryFiles' | 'stray' | 'strayFiles' | 'toolingStray'> {
  const text = readText(join(dir, manifestFile)).toLowerCase();
  const found = PY_LOGGERS.filter((name) => text.includes(name));

  return {
    dir,
    name: /name\s*=\s*["']([^"']+)/.exec(text)?.[1] ?? dir,
    language: 'python',
    loggers: found.filter((name) => name !== 'abbacchio-transport'),
    abbacchio: found.filter((name) => name === 'abbacchio-transport'),
  };
}

export function inventoryCode(root: string): PackageReport[] {
  const files = walk(root);

  const manifests = files.filter((f) =>
    /(^|\/)(package\.json|pyproject\.toml|requirements\.txt)$/.test(f),
  );

  const packages = new Map<string, PackageReport>();

  for (const manifest of manifests) {
    const dir = manifest.slice(0, manifest.lastIndexOf('/')) || root;

    if (packages.has(dir) && !manifest.endsWith('package.json')) continue;

    const base = manifest.endsWith('package.json')
      ? nodePackage(dir)
      : pythonPackage(dir, manifest.slice(dir.length + 1));

    packages.set(dir, { ...base, telemetryFiles: [], stray: 0, strayFiles: [], toolingStray: 0 });
  }

  const dirs = [...packages.keys()];

  for (const file of files) {
    if (!JS_FILE.test(file) && !PY_FILE.test(file)) continue;
    const owner = ownerOf(file, dirs);

    if (!owner) continue;
    const report = packages.get(owner)!;
    const rel = relative(root, file);
    const text = readText(file);

    if (isTestPath(rel)) continue;

    if (TELEMETRY_MARKERS.some((marker) => marker.test(text))) report.telemetryFiles.push(rel);
    const count = countStray(file, text);

    if (count > 0 && isToolingPath(rel)) report.toolingStray += count;
    else if (count > 0) {
      report.stray += count;
      report.strayFiles.push({ file: rel, count });
    }
  }

  for (const report of packages.values()) {
    report.dir = relative(root, report.dir) || '.';
    report.strayFiles.sort((a, b) => b.count - a.count);
    report.strayFiles = report.strayFiles.slice(0, 5);
  }

  return [...packages.values()].sort((a, b) => a.dir.localeCompare(b.dir));
}

type Row = Record<string, string | number | null>;

async function sql(query: string): Promise<Row[]> {
  const response = await fetch(`${ENDPOINT}/api/sql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: query }),
  });

  // SAFETY: /api/sql answers `{ rows }` or `{ error }`.
  const body = (await response.json()) as { rows?: Row[]; error?: string };

  if (!response.ok || body.error) throw new Error(body.error || `HTTP ${response.status}`);

  return body.rows ?? [];
}

export interface ChannelReport {
  channel: string;
  logs: number;
  errors: number;
  metrics: number;
  unitless: string[];
  spans: number;
  /** Logs, and errors among them, that say which trace they belong to. */
  linkedLogs: number;
  linkedErrors: number;
  /** Traces of this channel that another channel is part of too. */
  traces: number;
  sharedTraces: number;
  /** Metric attribute keys with more than 100 distinct values: ids, raw paths, numbers. */
  manyValued: { key: string; values: number }[];
  /** Metric points, those with no `service.version`, and whether the newest ones still lack it. */
  points: number;
  unversioned: number;
  stillUnversioned: boolean;
  /** Memory metrics that do not say which process sent them. */
  anonymousMemory: string[];
  /** Whether it reports frozen frames or a blocked event loop. */
  reportsPauses: boolean;
  /** Errors that are an HTTP 4xx: refusals the app may expect. */
  refusals: number;
}

/** The names Abbacchio reads pauses from (`lib/pauses.ts` in its server). */
const PAUSE_NAME =
  /(?:^|[._])(?:long_?(?:animation_?)?(?:frame|task)s?|event_?loop[._]?(?:lag|delay))/i;

export const isPauseMetric = (name: string) => PAUSE_NAME.test(name);

async function inventoryTelemetry(): Promise<ChannelReport[] | null> {
  try {
    const health = await fetch(`${ENDPOINT}/health`);

    if (!health.ok) return null;
  } catch {
    return null;
  }

  const sinceMs = Date.now() - 86_400_000;
  const sinceNs = `${sinceMs}000000`;
  const channels = new Map<string, ChannelReport>();

  const of = (channel: Row[string]) => {
    const name = String(channel ?? '(none)');

    const report = channels.get(name) ?? {
      channel: name,
      logs: 0,
      errors: 0,
      metrics: 0,
      unitless: [],
      spans: 0,
      linkedLogs: 0,
      linkedErrors: 0,
      traces: 0,
      sharedTraces: 0,
      manyValued: [],
      points: 0,
      unversioned: 0,
      stillUnversioned: false,
      anonymousMemory: [],
      reportsPauses: false,
      refusals: 0,
    };

    channels.set(name, report);

    return report;
  };

  for (const row of await sql(
    `SELECT channel, COUNT(*) AS n, SUM(level >= 50) AS e,
            COUNT(trace_id) AS linked, SUM(level >= 50 AND trace_id IS NOT NULL) AS linked_errors
     FROM logs WHERE time >= ${sinceMs} GROUP BY channel`,
  )) {
    const report = of(row.channel);

    report.logs = Number(row.n);
    report.errors = Number(row.e ?? 0);
    report.linkedLogs = Number(row.linked);
    report.linkedErrors = Number(row.linked_errors ?? 0);
  }

  for (const row of await sql(
    `SELECT channel, name, COALESCE(MAX(unit), '') AS unit FROM metrics WHERE time_unix_nano >= ${sinceNs} GROUP BY channel, name`,
  )) {
    const report = of(row.channel);

    report.metrics++;

    if (!row.unit) report.unitless.push(String(row.name));

    if (isPauseMetric(String(row.name))) report.reportsPauses = true;
  }

  for (const row of await sql(
    `SELECT channel, COUNT(*) AS n, COUNT(version) AS versioned,
            MAX(time_unix_nano) / 1000000 AS newest,
            MAX(CASE WHEN version IS NULL THEN time_unix_nano END) / 1000000 AS newest_without
     FROM (SELECT channel, time_unix_nano, json_extract(attributes, '$."service.version"') AS version
           FROM metrics WHERE time_unix_nano >= ${sinceNs}) AS points GROUP BY channel`,
  )) {
    const report = of(row.channel);

    report.points = Number(row.n);
    report.unversioned = report.points - Number(row.versioned);
    // A process started before the version was added stops sending without it.
    report.stillUnversioned =
      report.unversioned > 0 && Number(row.newest) - Number(row.newest_without) < 5 * 60_000;
  }

  for (const row of await sql(
    `SELECT DISTINCT channel, name FROM metrics
     WHERE time_unix_nano >= ${sinceNs} AND unit = 'By'
       AND (name LIKE '%used%' OR name LIKE '%rss%' OR name LIKE '%heap%') AND name NOT LIKE '%limit%'
       AND COALESCE(json_extract(attributes, '$."service.instance.id"'),
                    json_extract(attributes, '$.instance'), json_extract(attributes, '$.sessionId'),
                    json_extract(attributes, '$."session.id"'), json_extract(attributes, '$.pid')) IS NULL`,
  )) {
    of(row.channel).anonymousMemory.push(String(row.name));
  }

  for (const row of await sql(
    `SELECT channel, COUNT(*) AS n FROM logs
     WHERE time >= ${sinceMs} AND level >= 50
       AND CAST(COALESCE(json_extract(data, '$.status'), json_extract(data, '$.statusCode')) AS TEXT)
           GLOB '4[0-9][0-9]'
     GROUP BY channel`,
  )) {
    of(row.channel).refusals = Number(row.n);
  }

  for (const row of await sql(
    `SELECT channel, COUNT(*) AS n FROM traces WHERE start_time_ms >= ${sinceMs} GROUP BY channel`,
  )) {
    of(row.channel).spans = Number(row.n);
  }

  for (const row of await sql(
    `WITH seen AS (
       SELECT DISTINCT trace_id, channel FROM traces WHERE start_time_ms >= ${sinceMs}
     ), shared AS (
       SELECT trace_id FROM seen GROUP BY trace_id HAVING COUNT(*) > 1
     )
     SELECT s.channel AS channel, COUNT(*) AS n, COUNT(x.trace_id) AS shared
     FROM seen s LEFT JOIN shared x ON x.trace_id = s.trace_id GROUP BY s.channel`,
  )) {
    of(row.channel).traces = Number(row.n);
    of(row.channel).sharedTraces = Number(row.shared);
  }

  for (const row of await sql(
    `SELECT m.channel AS channel, j.key AS key, COUNT(DISTINCT j.value) AS n
     FROM metrics m, json_each(m.attributes) j
     WHERE m.time_unix_nano >= ${sinceNs}
     GROUP BY 1, 2 HAVING n > 100 ORDER BY n DESC LIMIT 50`,
  )) {
    of(row.channel).manyValued.push({ key: String(row.key), values: Number(row.n) });
  }

  // Abbacchio's own browser monitor, not the app.
  channels.delete('chrome-monitor');

  return [...channels.values()].sort((a, b) => a.channel.localeCompare(b.channel));
}

const share = (part: number, of: number) =>
  of === 0 ? 'none' : `${Math.round((100 * part) / of)}%`;

function print(root: string, packages: PackageReport[], channels: ChannelReport[] | null) {
  console.log(`App: ${root}`);
  console.log(
    '\n== Packages (stray = console.* / print( outside tests; tooling = scripts, CLIs, benchmarks) ==',
  );

  if (packages.length === 0)
    console.log('none found (no package.json, pyproject.toml or requirements.txt)');

  const quiet = packages.filter(
    (p) =>
      p.stray === 0 &&
      p.abbacchio.length === 0 &&
      p.loggers.length === 0 &&
      p.telemetryFiles.length === 0,
  );

  for (const p of packages.filter((p) => !quiet.includes(p))) {
    const sends = p.abbacchio.length > 0 ? p.abbacchio.join(', ') : '-';
    const loggers = p.loggers.length > 0 ? p.loggers.join(', ') : '-';

    console.log(
      `\n${p.dir} (${p.language})  logging: ${loggers}  abbacchio: ${sends}  stray: ${p.stray}  tooling: ${p.toolingStray}`,
    );

    if (p.telemetryFiles.length > 0)
      console.log(
        `  telemetry modules: ${p.telemetryFiles.slice(0, 4).join(', ')}${p.telemetryFiles.length > 4 ? ', …' : ''}`,
      );

    for (const f of p.strayFiles) console.log(`  ${String(f.count).padStart(4)}  ${f.file}`);
  }

  if (quiet.length > 0)
    console.log(
      `\nNo logging, no Abbacchio, no stray output: ${quiet.map((p) => p.dir).join(', ')}`,
    );

  console.log(`\n== What arrived in the last 24 h (${ENDPOINT}) ==`);

  if (channels === null) {
    console.log('Abbacchio is not reachable: start it (bunx @abbacchio/api) or set ABBACCHIO_URL.');

    return;
  }

  if (channels.length === 0) console.log('nothing: no channel sent logs, metrics or spans');

  for (const c of channels) printChannel(c, channels.length === 1);
}

function printChannel(c: ChannelReport, alone: boolean) {
  console.log(
    `\n${c.channel}: ${c.logs} logs (${c.errors} errors), ${c.metrics} metrics, ${c.spans} spans`,
  );

  if (c.logs > 0)
    console.log(
      `  linked to a trace: ${share(c.linkedLogs, c.logs)} of the logs, ${share(c.linkedErrors, c.errors)} of the errors`,
    );

  if (c.traces > 0 && !alone)
    console.log(`  traces shared with another channel: ${share(c.sharedTraces, c.traces)}`);

  if (c.unitless.length > 0)
    console.log(
      `  metrics with no unit (${c.unitless.length}): ${c.unitless.slice(0, 8).join(', ')}${c.unitless.length > 8 ? ', …' : ''}`,
    );

  if (c.unversioned > 0)
    console.log(
      `  metrics with no service.version: ${share(c.unversioned, c.points)}${c.stillUnversioned ? '' : ' (none in the last minutes it sent: fixed since, or an old process)'}`,
    );

  if (c.anonymousMemory.length > 0)
    console.log(
      `  memory that does not say its process: ${c.anonymousMemory.slice(0, 5).join(', ')}${c.anonymousMemory.length > 5 ? ', …' : ''}`,
    );

  if (c.metrics > 0 && !c.reportsPauses)
    console.log('  no pause metric: a frozen screen or a blocked event loop would not be seen');

  if (c.refusals > 0)
    console.log(
      `  errors that are a refusal (HTTP 4xx): ${c.refusals} of ${c.errors}: expected ones are info or warn`,
    );

  for (const m of c.manyValued.slice(0, 5))
    console.log(`  attribute "${m.key}" takes ${m.values} values: an id, a raw path or a number?`);
}

function selfTest() {
  const assert = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`self-test failed: ${what}`);
  };

  assert(isTestPath('src/__tests__/a.ts') && isTestPath('src/a.test.tsx'), 'js tests');
  assert(isTestPath('pkg/tests/test_a.py') && isTestPath('a_test.py'), 'python tests');
  assert(!isTestPath('src/latest/a.ts') && !isTestPath('src/contest.ts'), 'not tests');
  assert(countStray('a.ts', 'console.log(1);\nconsole.error(e);\nlog.info()') === 2, 'js stray');
  assert(countStray('a.py', 'print("x")\n  print(y)\nlogger.info(z)') === 2, 'python stray');
  assert(isToolingPath('scripts/build.ts') && isToolingPath('pkg/bin/cli.js'), 'tooling paths');
  assert(!isToolingPath('src/scriptsList.ts'), 'not tooling');
  assert(
    ownerOf('/r/packages/a/src/x.ts', ['/r', '/r/packages/a']) === '/r/packages/a',
    'deepest owner',
  );
  assert(ownerOf('/r/packages/ab/x.ts', ['/r/packages/a']) === null, 'prefix is not a parent');
  assert(
    ['ui.long_frame', 'browser.longtask', 'process.event_loop.lag'].every(isPauseMetric),
    'pause metrics',
  );
  assert(!isPauseMetric('http.server.duration') && !isPauseMetric('event_loop.turns'), 'no pause');
  console.log('self-test ok');
}

if (import.meta.main) {
  const args = process.argv.slice(2);

  if (args.includes('--self-test')) {
    selfTest();
    process.exit(0);
  }

  const root = resolve(args.find((a) => !a.startsWith('--')) ?? '.');
  const packages = inventoryCode(root);
  const channels = await inventoryTelemetry();

  if (args.includes('--json')) console.log(JSON.stringify({ root, packages, channels }, null, 2));
  else print(root, packages, channels);
}
