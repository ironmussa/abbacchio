#!/usr/bin/env bun
/**
 * Looks for each type of problem in the telemetry stored in Abbacchio.
 *
 *   bun detect.ts                      # last 24 h, every channel
 *   bun detect.ts 60                   # last 60 min
 *   bun detect.ts 1440 --only slow-screen,errors
 *   bun detect.ts --channel my-app
 *   bun detect.ts --json
 *   bun detect.ts --self-test
 *
 * Every type ends as FOUND, CLEAR or NO DATA. NO DATA means the app does not
 * send what the check reads, so nothing is known: it is not a pass.
 * Read-only.
 */

const ENDPOINT = process.env.ABBACCHIO_URL || process.env.OTLP_ENDPOINT || 'http://localhost:4000';
const MINUTE = 60_000;
const SHOWN = 6;

type Row = Record<string, string | number | null>;

interface Change {
  kind: string;
  channel: string;
  summary: string;
  /** The span or metric of the finding, when it is about one. */
  name?: string;
  count?: number;
  usualBefore?: number;
  builds?: { version: string; pauses: number }[];
}

interface Window {
  sinceMs: number;
  /** ` AND channel = …`, or empty for every channel. */
  ofChannel: string;
}

interface Telemetry extends Window {
  sql(query: string): Promise<Row[]>;
  changes: Change[];
  notes: string[];
}

interface Result {
  /** What was found; the kinds take turns, so that a long one does not hide the rest. */
  found: string[];
  /** Why nothing can be said; only when nothing was found. */
  noData?: string;
}

type Detector = (telemetry: Telemetry) => Promise<Result>;

const num = (value: Row[string]) => Number(value ?? 0);
const mb = (bytes: number) => `${Math.round(bytes / 1_048_576)} MB`;
const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;
const nanos = (ms: number) => `${ms}000000`;

/** One problem per shape of message: ids, numbers, quoted text and paths are dropped. */
function patternOf(msg: string): string {
  return msg
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\b[0-9a-f]{16,}\b/gi, '<id>')
    .replace(/(["'`]).*?\1/g, '<str>')
    .replace(/(?:[\\/]+[\w.-]+){2,}/g, '<path>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function countPatterns(rows: Row[]): { channel: string; pattern: string; count: number }[] {
  const groups = new Map<string, { channel: string; pattern: string; count: number }>();

  for (const row of rows) {
    const channel = String(row.channel);
    const pattern = patternOf(String(row.msg));
    const key = `${channel}\u0000${pattern}`;
    const group = groups.get(key) ?? { channel, pattern, count: 0 };

    group.count += num(row.n);
    groups.set(key, group);
  }

  return [...groups.values()].sort((a, b) => b.count - a.count);
}

const ofKind = (changes: Change[], ...kinds: string[]) =>
  changes.flatMap((c) => (kinds.includes(c.kind) ? `[${c.kind}] ${c.channel}: ${c.summary}` : []));

/** One of each list in turn: only the first lines are printed. */
function takeTurns(...lists: string[][]): string[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));

  return Array.from({ length: longest }, (_, i) => lists.flatMap((list) => list[i] ?? [])).flat();
}

const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * Which builds a failing span fails in. A test instance or a worktree that
 * reports to the same channel can fail every time while the real app is fine.
 */
async function failuresByBuild(t: Telemetry, { channel, name = '' }: Change): Promise<string> {
  const rows = await t.sql(
    `SELECT json_extract(attributes, '$."service.version"') AS build, COUNT(*) AS n,
            SUM(CASE WHEN status_code = 2 THEN 1 ELSE 0 END) AS failed
     FROM traces WHERE ${inWindow.traces(t)} AND channel = ${quoted(channel)} AND name = ${quoted(name)}
     GROUP BY 1 ORDER BY failed DESC LIMIT 4`,
  );

  if (rows.length < 2) return '';

  const builds = rows.map(
    (r) => `${String(r.build ?? 'no version').replaceAll('"', '')} ${r.failed}/${r.n}`,
  );

  return ` (by build: ${builds.join(', ')})`;
}

async function count(t: Telemetry, table: string, where: string): Promise<number> {
  const [row] = await t.sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`);

  return num(row?.n ?? 0);
}

const inWindow = {
  logs: (t: Window) => `time >= ${t.sinceMs}${t.ofChannel}`,
  traces: (t: Window) => `start_time_ms >= ${t.sinceMs}${t.ofChannel}`,
  metrics: (t: Window) => `time_unix_nano >= ${nanos(t.sinceMs)}${t.ofChannel}`,
};

/** New and worse errors, then the ones that simply keep happening: old is not harmless. */
const errors: Detector = async (t) => {
  const rows = await t.sql(
    `SELECT channel, SUBSTR(msg, 1, 400) AS msg, COUNT(*) AS n FROM logs
     WHERE ${inWindow.logs(t)} AND level >= 50 GROUP BY 1, 2 ORDER BY n DESC LIMIT 2000`,
  );

  const repeated = countPatterns(rows).flatMap((g) =>
    g.count >= 5 ? `[repeated] ${g.channel}: ${g.count}x ${g.pattern}` : [],
  );

  const failing = await Promise.all(
    t.changes.flatMap((c) =>
      c.kind === 'span-failing'
        ? failuresByBuild(t, c).then(
            (builds) => `[span-failing] ${c.channel}: ${c.summary}${builds}`,
          )
        : [],
    ),
  );

  const found = takeTurns(
    failing,
    ofKind(t.changes, 'more-errors'),
    ofKind(t.changes, 'new-error'),
    repeated,
  );

  if (found.length > 0 || (await count(t, 'logs', inWindow.logs(t))) > 0) return { found };

  return { found, noData: 'no logs in the window' };
};

const byBuild = ({ builds = [] }: Change) =>
  builds.length > 1
    ? ` (by build: ${builds
        .slice(0, 4)
        .map((b) => `${b.version} ${b.pauses}`)
        .join(', ')})`
    : '';

/** What a person sees freeze. Needs a metric of blocked frames or tasks. */
const slowScreen: Detector = async (t) => {
  const found = t.changes.flatMap((c) =>
    c.kind === 'blocked' ? `${c.channel}: ${c.summary}${byBuild(c)}` : [],
  );

  const [usual] = t.changes.flatMap((c) => (c.kind === 'blocked' ? (c.usualBefore ?? 0) : []));

  if (usual !== undefined) {
    // The notes first: they say how far to trust the rest.
    return {
      found: [...t.notes, `A usual earlier period had ${usual} pauses, all together`, ...found],
    };
  }

  const measured = await count(
    t,
    'metrics',
    `${inWindow.metrics(t)} AND (name LIKE '%long%frame%' OR name LIKE '%long%task%' OR name LIKE '%event%loop%')`,
  );

  // The metric may only be sent when something blocks: look further back before calling it missing.
  const ever =
    measured || (await count(t, 'metrics', `name LIKE '%long%frame%' OR name LIKE '%long%task%'`));

  return ever
    ? { found }
    : { found, noData: 'no metric of blocked frames or event loop delay (such as ui.long_frame)' };
};

/** Operations slower than before, then the ones that always make somebody wait. */
const slowOperations: Detector = async (t) => {
  const rows = await t.sql(
    `SELECT channel, name, COUNT(*) AS n, AVG(duration_ms) AS mean,
            SUM(CASE WHEN duration_ms >= 1000 THEN 1 ELSE 0 END) AS slow
     FROM traces WHERE ${inWindow.traces(t)} GROUP BY 1, 2
     HAVING SUM(CASE WHEN duration_ms >= 1000 THEN 1 ELSE 0 END) >= 5 ORDER BY slow DESC LIMIT 100`,
  );

  const slow = rows
    .filter((r) => num(r.slow) / num(r.n) >= 0.05)
    .map(
      (r) =>
        `[over 1 s] ${r.channel}: ${r.name} in ${r.slow} of ${r.n} (${pct(num(r.slow) / num(r.n))}), mean ${Math.round(num(r.mean))} ms`,
    );

  const found = takeTurns(ofKind(t.changes, 'span-slower', 'metric-slower'), slow);

  if (found.length > 0 || (await count(t, 'traces', inWindow.traces(t))) > 0) return { found };

  return { found, noData: 'no spans in the window' };
};

/** Work done many times where once would do: N+1 inside a trace, and callers that poll. */
const repeatedWork: Detector = async (t) => {
  const children = await t.sql(
    `SELECT channel, name, COUNT(*) AS parents, MAX(n) AS most FROM (
       SELECT channel, name, trace_id, parent_span_id, COUNT(*) AS n FROM traces
       WHERE ${inWindow.traces(t)} AND parent_span_id IS NOT NULL AND parent_span_id <> ''
       GROUP BY 1, 2, 3, 4 HAVING COUNT(*) >= 10
     ) AS repeated GROUP BY 1, 2 ORDER BY parents DESC LIMIT 20`,
  );

  const urls = await t.sql(
    `SELECT channel, url, COUNT(*) AS n, COUNT(DISTINCT minute) AS minutes FROM (
       SELECT channel, CAST(start_time_ms / ${MINUTE} AS INTEGER) AS minute,
              COALESCE(json_extract(attributes, '$."http.route"'),
                       json_extract(attributes, '$."http.url"'),
                       json_extract(attributes, '$."url.path"')) AS url
       FROM traces WHERE ${inWindow.traces(t)}
     ) AS calls WHERE url IS NOT NULL GROUP BY 1, 2 HAVING COUNT(*) >= 100 ORDER BY n DESC LIMIT 200`,
  );

  // Called in most of the minutes the channel was active: maybe a timer, maybe a busy person.
  const active = await t.sql(
    `SELECT channel, COUNT(DISTINCT CAST(start_time_ms / ${MINUTE} AS INTEGER)) AS minutes
     FROM traces WHERE ${inWindow.traces(t)} GROUP BY 1`,
  );

  const activeMinutes = new Map(active.map((r) => [r.channel, num(r.minutes)]));

  const found = [
    ...children.map(
      (r) =>
        `[same child] ${r.channel}: ${r.name} up to ${r.most}x under one parent, in ${r.parents} parents`,
    ),
    ...urls
      .filter(
        (r) =>
          num(r.minutes) >= 30 &&
          num(r.minutes) >= 0.6 * (activeMinutes.get(r.channel) ?? Infinity),
      )
      .map(
        (r) =>
          `[constant] ${r.channel}: ${String(r.url).replaceAll('"', '')} ${r.n}x, in ${r.minutes} of ${activeMinutes.get(r.channel)} active minutes`,
      ),
  ];

  return found.length > 0 || active.length > 0
    ? { found }
    : { found, noData: 'no spans in the window' };
};

interface MemorySeries {
  label: string;
  /** Lowest value of each quarter of an hour, oldest first. */
  lows: number[];
}

/** The low point is what garbage collection leaves behind; a peak says nothing about a leak. */
function climbs({ label, lows }: MemorySeries): string | null {
  if (lows.length < 6) return null;

  const third = Math.floor(lows.length / 3);
  const first = Math.min(...lows.slice(0, third));
  const middle = Math.min(...lows.slice(third, -third));
  const last = Math.min(...lows.slice(-third));

  if (middle <= first || last <= middle || last < first * 1.3 || last - first < 50 * 1_048_576)
    return null;

  return `${label}: low point ${mb(first)} → ${mb(middle)} → ${mb(last)} in ${(lows.length / 4).toFixed(1)} h`;
}

/** One series per metric and process: two tabs mixed together look like a leak. */
const memory: Detector = async (t) => {
  const rows = await t.sql(
    `SELECT channel, name, instance, quarter, MIN(value) AS low FROM (
       SELECT channel, name, value, CAST(time_unix_nano / ${nanos(15 * MINUTE)} AS INTEGER) AS quarter,
              COALESCE(json_extract(attributes, '$."service.instance.id"'),
                       json_extract(attributes, '$.instance'), json_extract(attributes, '$.sessionId'),
                       json_extract(attributes, '$."session.id"'), json_extract(attributes, '$.pid')) AS instance
       FROM metrics WHERE ${inWindow.metrics(t)} AND unit = 'By'
         AND (name LIKE '%used%' OR name LIKE '%rss%' OR name LIKE '%heap%')
         AND name NOT LIKE '%limit%'
     ) AS points GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
  );

  const series = new Map<string, MemorySeries>();
  const anonymous = new Set<string>();

  for (const row of rows) {
    if (row.instance === null) anonymous.add(String(row.channel));

    const label = `${row.channel} ${row.name}${row.instance === null ? '' : ` (${row.instance})`}`;
    const one = series.get(label) ?? { label, lows: [] };

    one.lows.push(num(row.low));
    series.set(label, one);
  }

  const found = [...series.values()].flatMap((s) => climbs(s) ?? []);

  const mixed =
    anonymous.size > 0
      ? `unknown for ${[...anonymous].join(', ')}: the memory points do not say which process sent them`
      : undefined;

  if (found.length > 0) return { found: mixed ? [...found, mixed] : found };

  if (series.size === 0) return { found, noData: 'no memory metric in bytes (heap or rss)' };

  // Several tabs in one series hide a leak as easily as they invent one.
  if (mixed) return { found, noData: mixed };

  const longest = Math.max(...[...series.values()].map((s) => s.lows.length));

  return longest >= 6 ? { found } : { found, noData: 'less than 90 minutes of memory samples' };
};

/** Lines that bury the rest. */
const noisyLogs: Detector = async (t) => {
  const total = await count(t, 'logs', inWindow.logs(t));

  if (total === 0) return { found: [], noData: 'no logs in the window' };

  const rows = await t.sql(
    `SELECT channel, SUBSTR(msg, 1, 200) AS msg, COUNT(*) AS n FROM logs
     WHERE ${inWindow.logs(t)} GROUP BY 1, 2 ORDER BY n DESC LIMIT 5000`,
  );

  return {
    found: countPatterns(rows)
      .filter((g) => g.count >= 500 && g.count >= total * 0.05)
      .map((g) => `${g.channel}: ${g.count}x (${pct(g.count / total)} of all logs) ${g.pattern}`),
  };
};

/** What the other checks could not see because the app does not say it. */
const blindSpots: Detector = async (t) => {
  const linked = await t.sql(
    `SELECT channel, COUNT(*) AS n, COUNT(trace_id) AS linked FROM logs
     WHERE ${inWindow.logs(t)} AND level >= 50 GROUP BY 1`,
  );

  const unitless = await t.sql(
    `SELECT channel, COUNT(DISTINCT name) AS n FROM metrics
     WHERE ${inWindow.metrics(t)} AND (unit IS NULL OR unit = '') GROUP BY 1`,
  );

  const signals = await t.sql(
    `SELECT channel, SUM(logs) AS logs, SUM(spans) AS spans, SUM(points) AS points FROM (
       SELECT channel, COUNT(*) AS logs, 0 AS spans, 0 AS points FROM logs WHERE ${inWindow.logs(t)} GROUP BY 1
       UNION ALL SELECT channel, 0, COUNT(*), 0 FROM traces WHERE ${inWindow.traces(t)} GROUP BY 1
       UNION ALL SELECT channel, 0, 0, COUNT(*) FROM metrics WHERE ${inWindow.metrics(t)} GROUP BY 1
     ) AS sent GROUP BY 1`,
  );

  if (signals.length === 0) return { found: [], noData: 'nothing was sent in the window' };

  return {
    found: [
      ...linked
        .filter((r) => num(r.n) >= 5 && num(r.linked) < num(r.n) / 2)
        .map(
          (r) => `${r.channel}: only ${r.linked} of ${r.n} errors say which trace they belong to`,
        ),
      ...signals
        .filter((r) => num(r.logs) > 0 && num(r.spans) === 0)
        .map((r) => `${r.channel}: logs but no spans, so nothing says how long its work takes`),
      ...unitless.map((r) => `${r.channel}: ${r.n} metrics have no unit`),
    ],
  };
};

const DETECTORS = new Map<string, Detector>([
  ['errors', errors],
  ['slow-screen', slowScreen],
  ['slow-operations', slowOperations],
  ['repeated-work', repeatedWork],
  ['memory', memory],
  ['noisy-logs', noisyLogs],
  ['blind-spots', blindSpots],
]);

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

async function readChanges(
  minutes: number,
  channel: string | undefined,
): Promise<Pick<Telemetry, 'changes' | 'notes'>> {
  const query = new URLSearchParams({ windowMinutes: String(minutes), limit: '100' });

  if (channel) query.set('channel', channel);

  const response = await fetch(`${ENDPOINT}/api/changes?${query}`);

  if (!response.ok)
    throw new Error(`/api/changes answered HTTP ${response.status}: update Abbacchio`);

  // SAFETY: the shape documented in docs/api.md.
  const report = (await response.json()) as { findings: Change[]; notes: string[] };

  return { changes: report.findings, notes: report.notes };
}

/** A check that breaks must not read as a check that found nothing. */
async function run(detector: Detector, telemetry: Telemetry): Promise<Result> {
  try {
    return await detector(telemetry);
  } catch (err) {
    return { found: [], noData: `the check failed: ${err instanceof Error ? err.message : err}` };
  }
}

function print(name: string, { found, noData }: Result): void {
  if (found.length === 0) {
    console.log(noData ? `NO DATA  ${name}: ${noData}` : `CLEAR    ${name}`);

    return;
  }

  console.log(`FOUND    ${name}  → read problems/${name}.md`);

  for (const line of found.slice(0, SHOWN)) console.log(`           ${line.slice(0, 300)}`);

  if (found.length > SHOWN) console.log(`           … ${found.length - SHOWN} more (--json)`);
}

function selfTest(): void {
  const assert = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`self-test failed: ${what}`);
  };

  const MB = 1_048_576;
  const lows = (...values: number[]) => climbs({ label: 'heap', lows: values.map((v) => v * MB) });

  assert(patternOf('user 42 not found') === patternOf('user 97 not found'), 'numbers are dropped');
  assert(patternOf('GET /a/b failed') !== patternOf('PUT failed'), 'words are kept');
  assert(lows(100, 105, 150, 160, 220, 230) !== null, 'a climbing low point');
  assert(lows(100, 300, 110, 320, 100, 310) === null, 'peaks that go back down');
  assert(lows(100, 300, 300, 300, 300, 300) === null, 'a step that stays flat');
  assert(lows(100, 200, 300) === null, 'too few samples');

  const groups = countPatterns([
    { channel: 'a', msg: 'job 1', n: 2 },
    { channel: 'a', msg: 'job 2', n: 3 },
    { channel: 'b', msg: 'job 2', n: 1 },
  ]);

  assert(groups.length === 2 && groups[0]?.count === 5, 'groups by channel and shape');
  assert(takeTurns(['a', 'b'], [], ['c']).join('') === 'acb', 'kinds take turns');
  process.stdout.write('self-test ok\n');
}

async function main(args: string[]): Promise<void> {
  if (args.includes('--self-test')) return selfTest();

  const minutes = Number(args.find((a) => /^\d+$/.test(a)) ?? 1440);
  const only = args[args.indexOf('--only') + 1]?.split(',');
  const names = args.includes('--only') && only ? only : [...DETECTORS.keys()];
  const unknown = names.filter((name) => !DETECTORS.has(name));

  if (unknown.length > 0)
    throw new Error(
      `Unknown type ${unknown.join(', ')}. Types: ${[...DETECTORS.keys()].join(', ')}`,
    );

  const channel = args.includes('--channel') ? args[args.indexOf('--channel') + 1] : undefined;
  let judged: Pick<Telemetry, 'changes' | 'notes'>;

  try {
    judged = await readChanges(minutes, channel);
  } catch (err) {
    throw new Error(
      `Could not read Abbacchio at ${ENDPOINT} (${err instanceof Error ? err.message : err})`,
    );
  }

  const telemetry: Telemetry = {
    sinceMs: Date.now() - minutes * MINUTE,
    ofChannel: channel ? ` AND channel = ${quoted(channel)}` : '',
    sql,
    ...judged,
  };

  const results = new Map<string, Result>();

  for (const [name, detector] of DETECTORS)
    if (names.includes(name)) results.set(name, await run(detector, telemetry));

  if (args.includes('--json')) {
    console.log(JSON.stringify(Object.fromEntries(results), null, 2));

    return;
  }

  console.log(`Last ${minutes} min in ${ENDPOINT}\n`);

  for (const [name, result] of results) print(name, result);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
