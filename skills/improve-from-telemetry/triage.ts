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
  errorMessage: string | null;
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

    const durations = (
      await sql(
        `SELECT ${DURATION} AS d FROM traces
         WHERE name = ${quote(name)} AND start_time_ms >= ${sinceMs} ${logChannel}
         ORDER BY d LIMIT 10000`,
      )
    ).map((r) => Number(r.d));

    spans.push({
      name,
      count: Number(row.n),
      errors: Number(row.errors ?? 0),
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      max: Number(row.max_ms ?? 0),
      totalMs: Number(row.total_ms ?? 0),
      errorMessage: row.error_message ? String(row.error_message) : null,
    });
  }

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
    slowSpans: spans.sort((a, b) => b.totalMs - a.totalMs).slice(0, TOP),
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

  console.log('\n== Spans by total time ==');

  if (report.slowSpans.length === 0) console.log('none');

  for (const s of report.slowSpans) {
    const tail = s.p50 > 0 && s.p95 / s.p50 >= 5 ? '  ← long tail' : '';
    console.log(
      `${fmt(s.totalMs).padStart(10)} total  ${String(s.count).padStart(6)}×  p50 ${fmt(s.p50)}  p95 ${fmt(s.p95)}  max ${fmt(s.max)}  ${s.name}${tail}`,
    );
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
