#!/usr/bin/env bun
/**
 * Ranks what is wrong in a recent window of Abbacchio telemetry.
 *
 *   bun triage.ts                 # last 60 minutes
 *   bun triage.ts 240             # last 240 minutes
 *   bun triage.ts 60 my-channel   # one channel
 *   bun triage.ts --json
 *
 * Uses fetch rather than curl: some shell hooks truncate curl output, which
 * corrupts the JSON.
 */

const ENDPOINT = process.env.ABBACCHIO_URL || process.env.OTLP_ENDPOINT || 'http://localhost:4000';
const TOP = 10;
const ERROR_SAMPLE = 5000;

/** Points read per metric; a metric with more is summarized from its newest ones. */
const METRIC_SAMPLE = 20000;

type Row = Record<string, unknown>;

export interface ErrorGroup {
  pattern: string;
  namespace: string;
  level: string;
  count: number;
  firstMs: number;
  lastMs: number;
  traces: number;
  example: { msg: string; data: string; traceId: string | null };
}

export interface SpanStat {
  name: string;
  count: number;
  errors: number;
  p50: number;
  p95: number;
  max: number;
  totalMs: number;
  /** Time during which at least one span of this name was running. */
  wallMs: number;
  errorMessage: string | null;
}

export interface HttpPathStat {
  path: string;
  count: number;
  errors: number;
  totalMs: number;
  p95: number;
}

/**
 * The time covered by a set of [start, end] intervals. Spans that ran in
 * parallel count once, unlike the sum of their durations.
 */
export function wallClockMs(intervals: readonly (readonly [number, number])[]): number {
  let covered = 0;
  let end = -Infinity;

  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (to <= end) continue;
    covered += to - Math.max(from, end);
    end = to;
  }

  return covered;
}

/** A URL's path with its query dropped and id-like segments replaced. */
export function routeTemplate(url: string): string {
  const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];

  return path
    .split('/')
    .map((part) =>
      /^\d+$|[0-9a-f]{8}-[0-9a-f]{4}|^[\w-]{16,}$/i.test(part) && /[\d_-]/.test(part)
        ? ':id'
        : part,
    )
    .join('/');
}

/**
 * The shape of a message: ids, numbers, hex, quoted values and paths replaced
 * by placeholders, so "user 42 not found" and "user 97 not found" group.
 */
export function messagePattern(msg: string): string {
  return (
    msg
      // Serialized errors: keep "Name: message" instead of collapsing the JSON.
      .replace(
        /\{[^{}]*?"message"\s*:\s*"((?:[^"\\]|\\.)*)"[^]*?\}(?=\s|$)/g,
        (whole, message: string) => {
          const name = /"name"\s*:\s*"([^"]+)"/.exec(whole)?.[1];

          return name ? `${name}: ${message}` : message;
        },
      )
      .replace(/%[osdif]\s*/g, '')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
      .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
      .replace(/(["'`]).*?\1/g, '<str>')
      .replace(/(?:[A-Za-z]:)?(?:[\\/]+[\w.-]+){2,}/g, '<path>')
      .replace(/\b\d+(?:\.\d+)?\b/g, '<n>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200)
  );
}

export function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1);

  return sorted[Math.max(0, index)]!;
}

export function groupErrors(rows: Row[]): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup & { traceSet: Set<string> }>();

  for (const row of rows) {
    const msg = String(row.msg ?? '');
    const namespace = String(row.namespace ?? '');
    const pattern = messagePattern(msg);
    const key = `${namespace}\u0000${pattern}`;
    const time = Number(row.time);
    const traceId = row.trace_id ? String(row.trace_id) : null;
    let group = groups.get(key);

    if (!group) {
      group = {
        pattern,
        namespace,
        level: String(row.level_label ?? ''),
        count: 0,
        firstMs: time,
        lastMs: time,
        traces: 0,
        traceSet: new Set(),
        example: { msg, data: String(row.data ?? ''), traceId },
      };
      groups.set(key, group);
    }

    group.count++;
    group.firstMs = Math.min(group.firstMs, time);
    group.lastMs = Math.max(group.lastMs, time);

    if (traceId) group.traceSet.add(traceId);
  }

  return [...groups.values()]
    .map(({ traceSet, ...group }) => ({ ...group, traces: traceSet.size }))
    .sort((a, b) => b.count - a.count);
}

/** An attribute value as OTLP stores it: a scalar (arrays and maps are dropped when parsed). */
type AttributeValue = string | number | boolean;

type Attributes = Record<string, AttributeValue>;

/** A metric's points summarized: the cost it adds up to, not only its tail. */
export interface MetricStat {
  name: string;
  unit: string;
  kind: 'time' | 'size' | 'other';
  count: number;
  mean: number;
  p50: number;
  p95: number;
  max: number;
  total: number;
  /** Points of at least 10× the median, and the share of the total they hold. */
  outliers: number;
  outlierShare: number;
  /** The attribute whose values split the total most unevenly, and its top values. */
  split: { key: string; values: { value: string; count: number; total: number }[] } | null;
}

/** Whether a metric measures time, size, or something else, from its unit or name. */
export function metricKind(name: string, unit: string): MetricStat['kind'] {
  const text = `${unit} ${name}`.toLowerCase();

  if (/\b(ms|s|us|ns|seconds?|milliseconds?)\b|_ms\b|duration|latency|elapsed|_time\b/.test(text))
    return 'time';

  if (/\b(by|bytes?|kb|mb|chars?)\b|bytes|size|chars|length/.test(text)) return 'size';

  return 'other';
}

/**
 * The attribute key that best explains where a metric's total goes: among
 * keys on half the points or more, with 2 to 100 distinct values (paths with
 * their ids replaced) and no value on 90 % of them, the one whose largest value holds the biggest share of the total. Keys that
 * differ on every point (ids) or barely at all explain nothing.
 */
export function bestSplit(
  points: readonly { value: number; attributes: Attributes }[],
): MetricStat['split'] {
  const byKey = new Map<string, Map<string, { count: number; total: number }>>();

  for (const point of points) {
    for (const [key, raw] of Object.entries(point.attributes)) {
      if (raw === '') continue;
      const text = String(raw);
      const value = /^(\/|https?:\/\/)/.test(text) ? routeTemplate(text) : text;
      const values = byKey.get(key) ?? new Map();
      const entry = values.get(value) ?? { count: 0, total: 0 };
      entry.count++;
      entry.total += point.value;
      values.set(value, entry);
      byKey.set(key, values);
    }
  }

  let best: {
    key: string;
    share: number;
    values: Map<string, { count: number; total: number }>;
  } | null = null;

  for (const [key, values] of byKey) {
    if (values.size < 2 || values.size > 100) continue;
    const counts = [...values.values()].map((v) => v.count);
    const present = counts.reduce((a, b) => a + b, 0);

    // A key on few points explains only those; one with the same value on nearly
    // every point (one view, one method) explains nothing.
    if (present < points.length / 2 || Math.max(...counts) / present >= 0.9) continue;
    const totals = [...values.values()].map((v) => v.total);
    const sum = totals.reduce((a, b) => a + b, 0);

    if (sum <= 0) continue;
    const share = Math.max(...totals) / sum;

    if (!best || share > best.share) best = { key, share, values };
  }

  if (!best) return null;

  return {
    key: best.key,
    values: [...best.values.entries()]
      .map(([value, v]) => ({ value, ...v }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 3),
  };
}

export function summarizeMetric(
  name: string,
  unit: string,
  points: readonly { value: number; attributes: Attributes }[],
): MetricStat {
  const sorted = points.map((p) => p.value).sort((a, b) => a - b);
  const total = sorted.reduce((a, b) => a + b, 0);
  const p50 = percentile(sorted, 0.5);
  const outlierValues = p50 > 0 ? sorted.filter((v) => v >= p50 * 10) : [];
  const outlierTotal = outlierValues.reduce((a, b) => a + b, 0);

  return {
    name,
    unit,
    kind: metricKind(name, unit),
    count: sorted.length,
    mean: sorted.length ? total / sorted.length : 0,
    p50,
    p95: percentile(sorted, 0.95),
    max: sorted.at(-1) ?? 0,
    total,
    outliers: outlierValues.length,
    outlierShare: total > 0 ? outlierTotal / total : 0,
    split: bestSplit(points),
  };
}

/** A key (route, path) called again and again: how often, and whether in the background. */
export interface RepeatStat {
  key: string;
  source: string;
  count: number;
  /** Calls per hour, over the hours this key was called. */
  perHour: number;
  /** Share of the hours the app made any call in which this key was called too. */
  presence: number;
  /** Median time between two calls, in seconds. */
  medianGapS: number;
  /** Called in nearly every hour the app was in use, 20 or more times an hour: a poller or a periodic refresh. */
  background: boolean;
  /** Sum and mean of a size metric with the same key, when one exists. */
  bytes: { total: number; mean: number; metric: string } | null;
}

const hourOf = (timeMs: number) => Math.floor(timeMs / 3_600_000);

/**
 * How one key was called. Hourly counts vary with how many views or tabs
 * were open, so a poller is told by presence instead: called in at least
 * 80 % of the hours the app was in use (`appHours`), 20 or more an hour.
 */
export function repeatStat(
  key: string,
  source: string,
  timesMs: readonly number[],
  appHours: ReadonlySet<number>,
): RepeatStat {
  const hours = new Set(timesMs.map(hourOf));
  const perHour = hours.size ? timesMs.length / hours.size : 0;

  const presence = appHours.size
    ? [...hours].filter((h) => appHours.has(h)).length / appHours.size
    : 0;

  const sorted = [...timesMs].sort((a, b) => a - b);

  const gaps = sorted
    .slice(1)
    .map((t, i) => t - sorted[i]!)
    .sort((a, b) => a - b);

  return {
    key,
    source,
    count: timesMs.length,
    perHour,
    presence,
    medianGapS: gaps.length ? percentile(gaps, 0.5) / 1000 : 0,
    background: appHours.size >= 3 && presence >= 0.8 && perHour >= 20,
    bytes: null,
  };
}

/** Attribute keys that name a route or path, OpenTelemetry's first. */
const ROUTE_KEYS = [
  'http.route',
  'url.path',
  'http.target',
  'route',
  'path',
  'http.url',
  'url.full',
  'url',
];

function routeOf(attributes: Attributes): string | null {
  for (const key of ROUTE_KEYS) {
    const value = attributes[key];

    if (value !== undefined && value !== '') return routeTemplate(String(value));
  }

  return null;
}

const isScalar = (value: unknown): value is AttributeValue =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

/** The `attributes` column, a JSON object: its scalar values, or none when it is not one. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- decoding boundary: a SQL row's column
function parseAttributes(raw: unknown): Attributes {
  if (raw === null || raw === undefined || raw === '') return {};

  try {
    const parsed: unknown = JSON.parse(String(raw));

    if (!isObject(parsed)) return {};

    return Object.fromEntries(Object.entries(parsed).filter(([, value]) => isScalar(value)));
  } catch {
    return {};
  }
}

async function sql(query: string): Promise<Row[]> {
  const response = await fetch(`${ENDPOINT}/api/sql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: query }),
  });

  const body = (await response.json()) as { rows?: Row[]; error?: string };

  if (!response.ok || body.error) throw new Error(body.error || `HTTP ${response.status}`);

  return body.rows ?? [];
}

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
/** Loggers put the namespace in the column or, for OTLP transports, in `data."log.namespace"`. */

const NAMESPACE = `COALESCE(namespace, json_extract(data, '$."log.namespace"'), json_extract(data, '$.service'))`;
const DURATION = 'COALESCE(duration_ms, end_time_ms - start_time_ms)';

async function collect(minutes: number, channel: string | undefined) {
  const sinceMs = Date.now() - minutes * 60_000;
  const logChannel = channel ? `AND channel = ${quote(channel)}` : '';

  const [volume] = await sql(
    `SELECT COUNT(*) AS logs, SUM(level >= 50) AS errors, SUM(level = 40) AS warnings
     FROM logs WHERE time >= ${sinceMs} ${logChannel}`,
  );

  const [spanVolume] = await sql(
    `SELECT COUNT(*) AS spans FROM traces WHERE start_time_ms >= ${sinceMs} ${logChannel}`,
  );

  const errorRows = await sql(
    `SELECT time, level_label, ${NAMESPACE} AS namespace, msg, data, trace_id FROM logs
     WHERE level >= 50 AND time >= ${sinceMs} ${logChannel}
     ORDER BY time DESC LIMIT ${ERROR_SAMPLE}`,
  );

  const warnRows = await sql(
    `SELECT time, level_label, ${NAMESPACE} AS namespace, msg, data, trace_id FROM logs
     WHERE level = 40 AND time >= ${sinceMs} ${logChannel}
     ORDER BY time DESC LIMIT ${ERROR_SAMPLE}`,
  );

  const spanRows = await sql(
    `SELECT name, COUNT(*) AS n, SUM(status_code = 2) AS errors,
            SUM(${DURATION}) AS total_ms, MAX(${DURATION}) AS max_ms,
            MAX(CASE WHEN status_code = 2 THEN status_message END) AS error_message
     FROM traces WHERE start_time_ms >= ${sinceMs} ${logChannel}
     GROUP BY name ORDER BY total_ms DESC LIMIT 50`,
  );

  const spans: SpanStat[] = [];

  for (const row of spanRows) {
    const name = String(row.name);

    const timed = await sql(
      `SELECT start_time_ms AS s, ${DURATION} AS d FROM traces
       WHERE name = ${quote(name)} AND start_time_ms >= ${sinceMs} ${logChannel}
       ORDER BY d LIMIT 10000`,
    );

    const durations = timed.map((r) => Number(r.d));
    const wallMs = wallClockMs(timed.map((r) => [Number(r.s), Number(r.s) + Number(r.d)]));

    spans.push({
      name,
      count: Number(row.n),
      errors: Number(row.errors ?? 0),
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      max: Number(row.max_ms ?? 0),
      totalMs: Number(row.total_ms ?? 0),
      wallMs,
      errorMessage: row.error_message ? String(row.error_message) : null,
    });
  }

  // HTTP spans share one name: group them by the path they called.
  const httpRows = await sql(
    `SELECT ${DURATION} AS d, status_code AS sc,
            COALESCE(json_extract(attributes, '$."http.route"'), json_extract(attributes, '$."http.url"'),
                     json_extract(attributes, '$."url.path"'), json_extract(attributes, '$."url.full"')) AS url
     FROM traces WHERE start_time_ms >= ${sinceMs} ${logChannel}
       AND (name = 'http.client' OR name LIKE 'HTTP %' OR name = 'fetch')
     LIMIT 20000`,
  );

  const byPath = new Map<string, { durations: number[]; errors: number }>();

  for (const row of httpRows) {
    if (!row.url) continue;
    const path = routeTemplate(String(row.url));
    const entry = byPath.get(path) ?? { durations: [], errors: 0 };
    entry.durations.push(Number(row.d));

    if (Number(row.sc) === 2) entry.errors++;
    byPath.set(path, entry);
  }

  const httpPaths: HttpPathStat[] = [...byPath.entries()]
    .map(([path, { durations, errors }]) => {
      const sorted = durations.sort((a, b) => a - b);

      return {
        path,
        count: sorted.length,
        errors,
        totalMs: sorted.reduce((sum, d) => sum + d, 0),
        p95: percentile(sorted, 0.95),
      };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, TOP);

  // Metrics: Gauges and Histograms by what they add up to over the window.
  const sinceNano = `${sinceMs}000000`;
  const metricChannel = channel ? `AND channel = ${quote(channel)}` : '';

  const metricNames = await sql(
    `SELECT name, COALESCE(unit, '') AS unit, COUNT(*) AS n, SUM(value) AS total FROM metrics
     WHERE time_unix_nano >= ${sinceNano} ${metricChannel} AND type IN ('Gauge', 'Histogram')
     GROUP BY name, unit ORDER BY n DESC LIMIT 60`,
  );

  const metrics: MetricStat[] = [];

  for (const row of metricNames) {
    const name = String(row.name);

    const points = await sql(
      `SELECT value, attributes FROM metrics
       WHERE time_unix_nano >= ${sinceNano} ${metricChannel} AND name = ${quote(name)}
       ORDER BY time_unix_nano DESC LIMIT ${METRIC_SAMPLE}`,
    );

    metrics.push(
      summarizeMetric(
        name,
        String(row.unit ?? ''),
        points.map((p) => ({ value: Number(p.value), attributes: parseAttributes(p.attributes) })),
      ),
    );
  }

  // Repeated calls: HTTP spans by path, and metric points that name a route.
  const callTimes = new Map<string, { source: string; times: number[] }>();
  // Spans and a metric can both count the same calls: per route, keep the source with the most.
  const bySource = new Map<string, number[]>();

  const addCall = (key: string, source: string, time: number) => {
    const id = `${source}\u0000${key}`;
    const times = bySource.get(id) ?? [];
    times.push(time);
    bySource.set(id, times);
  };

  const httpTimes = await sql(
    `SELECT start_time_ms AS t,
            COALESCE(json_extract(attributes, '$."http.route"'), json_extract(attributes, '$."http.url"'),
                     json_extract(attributes, '$."url.path"'), json_extract(attributes, '$."url.full"')) AS url
     FROM traces WHERE start_time_ms >= ${sinceMs} ${logChannel}
       AND (name = 'http.client' OR name LIKE 'HTTP %' OR name = 'fetch')
     LIMIT 50000`,
  );

  for (const row of httpTimes)
    if (row.url) addCall(routeTemplate(String(row.url)), 'spans', Number(row.t));
  // One metric per call is enough to count calls: the most frequent one carrying a route.
  const sizeByRoute = new Map<string, { total: number; count: number; metric: string }>();
  let countedFrom: string | null = null;

  for (const stat of metrics) {
    if (!['time', 'size'].includes(stat.kind)) continue;
    const isCounter = countedFrom === null && stat.kind === 'time';
    const isSize = stat.kind === 'size';

    if (!isCounter && !isSize) continue;

    const points = await sql(
      `SELECT time_unix_nano AS t, value, attributes FROM metrics
       WHERE time_unix_nano >= ${sinceNano} ${metricChannel} AND name = ${quote(stat.name)}
       LIMIT 50000`,
    );

    let routed = 0;

    for (const p of points) {
      const route = routeOf(parseAttributes(p.attributes));

      if (!route) continue;
      routed++;

      if (isCounter) addCall(route, stat.name, Number(p.t) / 1e6);

      if (isSize) {
        const entry = sizeByRoute.get(route) ?? { total: 0, count: 0, metric: stat.name };
        entry.total += Number(p.value);
        entry.count++;
        sizeByRoute.set(route, entry);
      }
    }

    if (isCounter && routed > 0) countedFrom = stat.name;
  }

  for (const [id, times] of bySource) {
    const separator = id.indexOf('\u0000');
    const source = id.slice(0, separator);
    const key = id.slice(separator + 1);
    const current = callTimes.get(key);

    if (!current || times.length > current.times.length) callTimes.set(key, { source, times });
  }

  const appHours = new Set([...callTimes.values()].flatMap(({ times }) => times.map(hourOf)));

  const all: RepeatStat[] = [...callTimes.entries()].map(([key, { source, times }]) => {
    const stat = repeatStat(key, source, times, appHours);
    const size = sizeByRoute.get(key);

    if (size)
      stat.bytes = { total: size.total, mean: size.total / size.count, metric: size.metric };

    return stat;
  });

  // The heaviest by bytes, then the most called that are not among them.
  const byBytes = [...all]
    .sort((a, b) => (b.bytes?.total ?? 0) - (a.bytes?.total ?? 0))
    .slice(0, TOP - 3);

  const byCount = [...all]
    .sort((a, b) => b.count - a.count)
    .filter((r) => !byBytes.includes(r))
    .slice(0, 3);

  const repeats = [...byBytes, ...byCount];

  const noisy = await sql(
    `SELECT ${NAMESPACE} AS namespace, msg, level_label, COUNT(*) AS n FROM logs
     WHERE time >= ${sinceMs} ${logChannel}
     GROUP BY namespace, msg ORDER BY n DESC LIMIT ${TOP}`,
  );

  return {
    window: { minutes, channel: channel ?? null, sinceMs },
    volume: {
      logs: Number(volume?.logs ?? 0),
      errors: Number(volume?.errors ?? 0),
      warnings: Number(volume?.warnings ?? 0),
      spans: Number(spanVolume?.spans ?? 0),
      errorsSampled: errorRows.length >= ERROR_SAMPLE,
    },
    errors: groupErrors(errorRows).slice(0, TOP),
    warnings: groupErrors(warnRows).slice(0, TOP),
    failingSpans: spans
      .filter((s) => s.errors > 0)
      .sort((a, b) => b.errors - a.errors)
      .slice(0, TOP),
    slowSpans: spans.sort((a, b) => b.wallMs - a.wallMs).slice(0, TOP),
    httpPaths,
    // Sums of a size or a level (memory, queue depth) mean nothing: only times add up.
    timeMetrics: metrics
      .filter((m) => m.kind === 'time')
      .sort((a, b) => b.total - a.total)
      .slice(0, TOP),
    // Without a unit the script cannot tell a duration from a level: listed apart.
    unitlessMetrics: metrics
      // Values like epoch times (a "last seen at") are not quantities.
      .filter((m) => m.kind === 'other' && !m.unit && m.p50 < 1e11)
      .sort((a, b) => b.total - a.total)
      .slice(0, TOP),
    metricSample: METRIC_SAMPLE,
    repeats,
    noisyLogs: noisy.map((r) => ({
      namespace: r.namespace,
      level: r.level_label,
      msg: String(r.msg).slice(0, 160),
      count: Number(r.n),
    })),
  };
}

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const fmt = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(1)} ms`);

function print(report: Awaited<ReturnType<typeof collect>>) {
  const { window, volume } = report;
  const perMinute = (n: number) => (n / window.minutes).toFixed(2);
  console.log(
    `Window: last ${window.minutes} min${window.channel ? `, channel ${window.channel}` : ''} (${ENDPOINT})`,
  );
  console.log(
    `Volume: ${volume.logs} logs, ${volume.errors} errors, ${volume.warnings} warnings, ${volume.spans} spans`,
  );

  if (volume.errorsSampled)
    console.log(`(errors sampled: only the newest ${ERROR_SAMPLE} were grouped)`);

  console.log('\n== Error groups (by message shape) ==');

  if (report.errors.length === 0) console.log('none');

  for (const g of report.errors) {
    console.log(
      `\n[${g.count}× · ${perMinute(g.count)}/min · ${g.traces} traces · ${clock(g.firstMs)}–${clock(g.lastMs)}] ${g.level} ${g.namespace || '(no namespace)'}`,
    );
    console.log(`  shape:   ${g.pattern}`);
    console.log(`  example: ${g.example.msg.slice(0, 200)}`);

    if (g.example.data && g.example.data !== '{}')
      console.log(`  data:    ${g.example.data.slice(0, 300)}`);

    if (g.example.traceId) console.log(`  trace:   ${g.example.traceId}`);
  }

  console.log('\n== Failing spans ==');

  if (report.failingSpans.length === 0) console.log('none');

  for (const s of report.failingSpans) {
    console.log(
      `${s.errors}/${s.count} failed  ${s.name}${s.errorMessage ? `  — ${s.errorMessage.slice(0, 160)}` : ''}`,
    );
  }

  console.log(
    '\n== Spans by time (wall = time with at least one running; sum = durations added) ==',
  );

  if (report.slowSpans.length === 0) console.log('none');

  for (const s of report.slowSpans) {
    const tail = s.p50 > 0 && s.p95 / s.p50 >= 5 ? '  ← long tail' : '';
    console.log(
      `${fmt(s.wallMs).padStart(10)} wall  ${fmt(s.totalMs).padStart(10)} sum  ${String(s.count).padStart(6)}×  p50 ${fmt(s.p50)}  p95 ${fmt(s.p95)}  max ${fmt(s.max)}  ${s.name}${tail}`,
    );
  }

  if (report.httpPaths.length > 0) {
    console.log('\n== HTTP calls by path ==');

    for (const h of report.httpPaths) {
      console.log(
        `${String(h.count).padStart(6)}×  ${String(h.errors).padStart(4)} failed  ${fmt(h.totalMs).padStart(10)} sum  p95 ${fmt(h.p95)}  ${h.path}`,
      );
    }
  }

  const metricLine = (m: MetricStat, time: boolean) => {
    const show = (value: number) =>
      time ? fmt(m.unit === 's' ? value * 1000 : value) : value.toFixed(value >= 100 ? 0 : 1);

    const sampled = m.count >= report.metricSample ? ' (newest points only)' : '';

    const skew =
      m.outlierShare >= 0.3
        ? `  ← ${Math.round(m.outlierShare * 100)}% of the total in ${m.outliers} outliers`
        : '';

    console.log(
      `${show(m.total).padStart(10)} total  ${String(m.count).padStart(6)}×${sampled}  mean ${show(m.mean)}  p50 ${show(m.p50)}  p95 ${show(m.p95)}  ${m.name}${m.unit ? ` (${m.unit})` : ''}${skew}`,
    );

    if (m.split) {
      const parts = m.split.values.map(
        (v) => `${v.value.slice(0, 60)} ${show(v.total)} (${v.count}×)`,
      );

      console.log(`             by ${m.split.key}: ${parts.join(' · ')}`);
    }
  };

  if (report.timeMetrics.length > 0) {
    console.log(
      '\n== Time metrics by total (what they cost over the window; outliers = points of 10× the median or more) ==',
    );

    for (const m of report.timeMetrics) metricLine(m, true);
  }

  if (report.unitlessMetrics.length > 0) {
    console.log(
      '\n== Metrics with no unit, by total (a duration among them belongs above: give it a unit) ==',
    );

    for (const m of report.unitlessMetrics) metricLine(m, false);
  }

  if (report.repeats.length > 0) {
    console.log(
      '\n== Repeated calls (heaviest by bytes, then most called; bytes from a size metric with the same route) ==',
    );

    for (const r of report.repeats) {
      const background = r.background
        ? `  ← every hour the app ran, ${r.medianGapS >= 1 ? `a call every ~${Math.round(r.medianGapS)} s` : 'in bursts (median gap under 1 s)'}`
        : '';

      const bytes = r.bytes
        ? `  ${Math.round(r.bytes.total / 1024)} KB total, ${Math.round(r.bytes.mean / 1024)} KB each`
        : '';

      console.log(
        `${String(r.count).padStart(6)}×  ${r.perHour.toFixed(0).padStart(5)}/h  ${Math.round(
          r.presence * 100,
        )
          .toString()
          .padStart(3)}% of hours  ${r.key}${bytes}${background}`,
      );
    }
  }

  console.log('\n== Warning groups ==');

  if (report.warnings.length === 0) console.log('none');

  for (const g of report.warnings)
    console.log(`${String(g.count).padStart(6)}×  ${g.namespace || '-'}  ${g.pattern}`);

  console.log('\n== Noisiest log lines ==');

  for (const n of report.noisyLogs) {
    console.log(`${String(n.count).padStart(6)}×  ${n.level}  ${n.namespace ?? '-'}  ${n.msg}`);
  }

  if (volume.logs === 0 && volume.spans === 0) {
    console.log(
      '\nNo telemetry in this window. That is not a healthy app: nothing was sent. Reproduce and rerun.',
    );
  }
}

function selfTest() {
  const assert = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`self-test failed: ${what}`);
  };

  assert(
    messagePattern('user 42 not found') === messagePattern('user 97 not found'),
    'numbers group',
  );
  assert(
    messagePattern('job 3f2504e0-4f89-11d3-9a0c-0305e82c3301 failed') === 'job <uuid> failed',
    'uuids group',
  );
  assert(
    messagePattern('open "a.txt" failed') === messagePattern('open "b.txt" failed'),
    'quoted values group',
  );
  assert(messagePattern('cannot read /home/u/a.ts') === 'cannot read <path>', 'paths group');
  assert(
    messagePattern(
      '[Boundary] {"__type":"Error","name":"ReferenceError","message":"X is not defined","stack":"at Y"} {"a":"b"}',
    ).startsWith('[Boundary] ReferenceError: X is not defined'),
    'serialized errors keep their message',
  );
  assert(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5) === 5, 'p50');
  assert(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95) === 10, 'p95');

  const groups = groupErrors([
    { time: 1, msg: 'x 1', namespace: 'a', trace_id: 't1' },
    { time: 2, msg: 'x 2', namespace: 'a', trace_id: 't2' },
    { time: 3, msg: 'x 3', namespace: 'b', trace_id: 't2' },
  ]);

  assert(groups.length === 2 && groups[0]!.count === 2 && groups[0]!.traces === 2, 'grouping');
  assert(metricKind('http.client.duration', 'ms') === 'time', 'time metric');
  assert(metricKind('http.client.response_chars', '') === 'size', 'size metric');
  assert(metricKind('queue.depth', '') === 'other', 'other metric');

  const split = bestSplit([
    { value: 900, attributes: { route: '/a', id: '1' } },
    { value: 50, attributes: { route: '/b', id: '2' } },
    { value: 50, attributes: { route: '/b', id: '3' } },
  ]);

  assert(
    split?.key === 'route' && split.values[0]!.value === '/a',
    'split names the dominant value',
  );

  const skewed = summarizeMetric(
    'x_ms',
    'ms',
    [10, 10, 10, 10, 5000].map((value) => ({ value, attributes: {} })),
  );

  assert(
    skewed.p50 === 10 && skewed.outliers === 1 && skewed.outlierShare > 0.9,
    'outliers flagged',
  );
  const now = Date.now();
  const poll = Array.from({ length: 4 * 240 }, (_, i) => now - i * 15_000);
  const hours = new Set(poll.map(hourOf));
  const poller = repeatStat('/runs', 'spans', poll, hours);
  assert(
    poller.background && Math.round(poller.medianGapS) === 15,
    'poller found, with its interval',
  );
  assert(!repeatStat('/once', 'spans', [now], hours).background, 'single call is not a poller');

  const nearConstant = bestSplit([
    ...Array.from({ length: 3 }, () => ({ value: 300, attributes: { view: 'a', invoker: 'x' } })),
    ...Array.from({ length: 18 }, () => ({ value: 10, attributes: { view: 'a', invoker: 'y' } })),
    { value: 5, attributes: { view: 'b', invoker: 'y' } },
  ]);

  assert(nearConstant?.key === 'invoker', 'a near-constant key is skipped');

  const byPath = bestSplit([
    { value: 500, attributes: { route: '/orders/abc123def456ghi789/items' } },
    { value: 500, attributes: { route: '/orders/zzz123def456ghi789/items' } },
    { value: 10, attributes: { route: '/health' } },
  ]);

  assert(
    byPath?.values[0]!.value === '/orders/:id/items' && byPath.values[0]!.count === 2,
    'paths split by shape',
  );
  console.log('self-test ok');
}

if (import.meta.main) {
  const args = process.argv.slice(2);

  if (args.includes('--self-test')) {
    selfTest();
    process.exit(0);
  }

  const json = args.includes('--json');
  const positional = args.filter((a) => !a.startsWith('--'));
  const minutes = Number(positional[0] ?? 60);
  const channel = positional[1];

  try {
    const health = await fetch(`${ENDPOINT}/health`);

    if (!health.ok) throw new Error(`HTTP ${health.status}`);
  } catch (err) {
    console.error(`Abbacchio is not reachable at ${ENDPOINT}: ${(err as Error).message}`);
    console.error('Start it (bunx @abbacchio/api) or set ABBACCHIO_URL.');
    process.exit(2);
  }

  const report = await collect(Number.isFinite(minutes) && minutes > 0 ? minutes : 60, channel);

  if (json) console.log(JSON.stringify(report, null, 2));
  else print(report);
}
