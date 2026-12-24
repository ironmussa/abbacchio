/**
 * "What changed?": the recent window of telemetry against the history before
 * it. Reports errors never seen before, errors more frequent than ever, and
 * spans and time metrics that got slower or started to fail. Pauses of the
 * interface are judged against a fixed limit instead: slow since always is
 * still slow.
 *
 * It answers with a few findings, not with rows: the reader is an agent. A
 * channel without history is not judged, because everything in it would look new.
 */
import type {
  ChannelActivity,
  ErrorLog,
  MetricPoint,
  SampleSet,
  SpanProfile,
  TelemetryStore,
  TimeRange,
} from '../storage/store.js';
import { messagePattern } from './message-pattern.js';
import {
  BUCKET_MS,
  bucketsNear,
  groupPauses,
  isPauseMetric,
  isRenderMetric,
  MIN_PAUSES,
  PAUSE_MS,
  type PauseGroup,
} from './pauses.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** An error group is "more frequent" from this many in the window on... */
const MIN_ERRORS = 5;

/** ...when it also beats its busiest earlier window by this factor. */
const ERROR_GROWTH = 2;

/** Durations needed before a median, and a p95, mean something. */
const MIN_SPANS = 20;
const MIN_SPANS_P95 = 100;

/**
 * A span is slower when it grew by the factor and by the milliseconds, and is
 * also above what its earlier periods usually reached: many spans are slow in
 * some hours and fast in others, and that is not a change.
 */
const P50_GROWTH = { factor: 1.5, ms: 10 };
const P95_GROWTH = { factor: 2, ms: 50 };

const MIN_FAILED_SPANS = 3;

/** Rise of the failure rate that counts, in points of 0-1. */
const FAILURE_RISE = 0.05;

/** Pauses cannot overlap: with a smaller share of different times, the times are those of batches. */
const DISTINCT_MOMENTS = 0.9;

export interface ChangeOptions {
  /** End of the window, epoch ms. */
  now: number;
  windowMinutes: number;
  baselineDays: number;
  channel?: string;
  /** Findings returned at most. */
  limit: number;
}

interface ErrorEvidence {
  count: number;
  /** Times seen in the history. */
  before: number;
  /** Most times seen in one earlier period as long as the window. */
  busiestBefore: number;
  firstSeen: number;
  lastSeen: number;
  /** `service.version` of the builds that logged it in the window. */
  versions: string[];
  example: { msg: string; time: number; traceId?: string };
}

type SpanNumbers = Pick<SpanProfile, 'count' | 'errors' | 'p50' | 'p95'>;

interface SpanEvidence {
  now: SpanNumbers;
  before: SpanNumbers & Pick<SpanProfile, 'usualHighP50' | 'usualHighP95'>;
}

interface PauseEvidence extends Omit<PauseGroup, 'pauses'> {
  count: number;
  p50: number;
  p95: number;
  worst: number;
  totalMs: number;
  /** Pauses of this metric, for whatever action, in the median earlier period that had any. */
  usualBefore: number;
  lastSeen: number;
  /** Pauses per `service.version`, most first: a test instance can hold most of them. */
  builds: { version: string; pauses: number }[];
}

export type ChangeFinding = { channel: string; summary: string } & (
  | ({ kind: 'new-error' | 'more-errors'; pattern: string; namespace?: string } & ErrorEvidence)
  | ({ kind: 'span-failing' | 'span-slower' | 'metric-slower'; name: string } & SpanEvidence)
  | ({ kind: 'blocked'; name: string } & PauseEvidence)
);

export interface ChangeReport {
  window: TimeRange;
  baseline: TimeRange;
  /** What the window holds per channel. Empty: nothing was sent, which is not "nothing is wrong". */
  activity: ChannelActivity[];
  /** Channels with no history to compare with; nothing is claimed about them. */
  notJudged: string[];
  findings: ChangeFinding[];
  /** Findings left out by `limit`. */
  omitted: number;
  notes: string[];
}

interface ErrorGroup {
  channel: string;
  namespace?: string;
  pattern: string;
  fatal: boolean;
  logs: ErrorLog[];
}

const groupKey = (...parts: string[]) => parts.join('\u0000');

function groupErrors(logs: ErrorLog[]): Map<string, ErrorGroup> {
  const groups = new Map<string, ErrorGroup>();

  for (const log of logs) {
    const pattern = messagePattern(log.msg);
    const key = groupKey(log.channel, log.namespace ?? '', pattern);
    const group = groups.get(key);

    if (group) {
      group.logs.push(log);
      group.fatal ||= log.level >= 60;
    } else {
      groups.set(key, {
        channel: log.channel,
        namespace: log.namespace,
        pattern,
        fatal: log.level >= 60,
        logs: [log],
      });
    }
  }

  return groups;
}

/** Most logs in one period of `lengthMs`, counting the periods back from `end`. */
function busiestPeriod(logs: ErrorLog[], end: number, lengthMs: number): number {
  const counts = new Map<number, number>();
  let busiest = 0;

  for (const { time } of logs) {
    const period = Math.floor((end - time) / lengthMs);
    const count = (counts.get(period) ?? 0) + 1;

    counts.set(period, count);
    busiest = Math.max(busiest, count);
  }

  return busiest;
}

function errorFinding(
  group: ErrorGroup,
  earlier: ErrorLog[],
  baseline: TimeRange,
  windowMs: number,
): ChangeFinding | null {
  const count = group.logs.length;
  const busiestBefore = busiestPeriod(earlier, baseline.until, windowMs);
  const isNew = earlier.length === 0;

  if (!isNew && (count < MIN_ERRORS || count < busiestBefore * ERROR_GROWTH)) return null;

  const times = group.logs.map((l) => l.time);
  const newest = group.logs.reduce((a, b) => (b.time > a.time ? b : a));
  const history = isNew ? 'never before' : `at most ${busiestBefore} in any earlier period as long`;

  return {
    kind: isNew ? 'new-error' : 'more-errors',
    channel: group.channel,
    namespace: group.namespace,
    pattern: group.pattern,
    summary: `${group.fatal ? 'Fatal error' : 'Error'} seen ${count}x, ${history}: ${group.pattern}`,
    count,
    before: earlier.length,
    busiestBefore,
    firstSeen: earlier.reduce((min, l) => Math.min(min, l.time), Math.min(...times)),
    lastSeen: newest.time,
    versions: [...new Set(group.logs.flatMap((l) => l.version ?? []))].sort(),
    example: { msg: newest.msg.slice(0, 500), time: newest.time, traceId: newest.traceId },
  };
}

function errorFindings(
  recent: ErrorLog[],
  history: ErrorLog[],
  baseline: TimeRange,
  windowMs: number,
): ChangeFinding[] {
  const earlier = groupErrors(history);

  return [...groupErrors(recent)]
    .sort(([, a], [, b]) => Number(b.fatal) - Number(a.fatal) || b.logs.length - a.logs.length)
    .flatMap(([key, group]) => {
      return errorFinding(group, earlier.get(key)?.logs ?? [], baseline, windowMs) ?? [];
    });
}

const ms = (value: number) => `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`;
const pct = (ratio: number) => `${Math.round(ratio * 100)}%`;

const grew = (
  now: number,
  before: number,
  usualHigh: number | null,
  by: { factor: number; ms: number },
) => now >= before * by.factor && now - before >= by.ms && now > (usualHigh ?? before);

/** What got worse in a span, or null. A failing span is not also reported as slow. */
function spanChange(
  now: SpanProfile,
  before: SpanProfile,
): Pick<ChangeFinding & { kind: 'span-failing' | 'span-slower' }, 'kind' | 'summary'> | null {
  const failing = now.errors / now.count;
  const failedBefore = before.errors / before.count;

  if (now.errors >= MIN_FAILED_SPANS && failing - failedBefore >= FAILURE_RISE) {
    return {
      kind: 'span-failing',
      summary: `${now.name} fails ${pct(failing)} of the time (${now.errors} of ${now.count}), before ${pct(failedBefore)}`,
    };
  }

  const count = Math.min(now.count, before.count);

  if (count >= MIN_SPANS && grew(now.p50, before.p50, before.usualHighP50, P50_GROWTH)) {
    return {
      kind: 'span-slower',
      summary: `${now.name} takes ${ms(now.p50)} (median), before ${ms(before.p50)}`,
    };
  }

  if (count >= MIN_SPANS_P95 && grew(now.p95, before.p95, before.usualHighP95, P95_GROWTH)) {
    return {
      kind: 'span-slower',
      summary: `${now.name} takes ${ms(now.p95)} at p95, before ${ms(before.p95)}`,
    };
  }

  return null;
}

function spanFindings(recent: SpanProfile[], history: SpanProfile[]): ChangeFinding[] {
  const earlier = new Map(history.map((p) => [groupKey(p.channel, p.name), p]));

  const findings = recent.flatMap((profile) => {
    const previous = earlier.get(groupKey(profile.channel, profile.name));
    const change = previous && spanChange(profile, previous);

    if (!change) return [];

    const { channel, name, count, errors, p50, p95 } = profile;
    const { channel: _channel, name: _name, ...before } = previous;

    return [{ ...change, channel, name, now: { count, errors, p50, p95 }, before }];
  });

  // Failures first; then by the time the change costs in the window.
  const cost = (f: (typeof findings)[number]) => (f.now.p50 - f.before.p50) * f.now.count;

  return findings.sort(
    (a, b) =>
      Number(b.kind === 'span-failing') - Number(a.kind === 'span-failing') || cost(b) - cost(a),
  );
}

/** Gauges get slower by the rule of the spans. */
const slowerGauges = (recent: SpanProfile[], history: SpanProfile[]): ChangeFinding[] =>
  spanFindings(recent, history).flatMap((finding) =>
    finding.kind === 'span-slower' ? { ...finding, kind: 'metric-slower' as const } : [],
  );

function truncationNotes(recent: SampleSet<ErrorLog>, history: SampleSet<ErrorLog>): string[] {
  const notes: string[] = [];

  if (recent.truncated) {
    notes.push(`Only the newest ${recent.samples.length} errors of the window were read.`);
  }

  if (history.truncated) {
    notes.push(
      `Only the newest ${history.samples.length} errors of the history were read: a "new" error may be older.`,
    );
  }

  return notes;
}

/** Nearest-rank percentile of values already sorted. */
const percentile = (sorted: number[], fraction: number) =>
  sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;

/** Pauses in the median earlier period that had any. */
function usualPauses(earlier: MetricPoint[], end: number, lengthMs: number): number {
  const counts = new Map<number, number>();

  for (const { timeMs } of earlier) {
    const period = Math.floor((end - timeMs) / lengthMs);

    counts.set(period, (counts.get(period) ?? 0) + 1);
  }

  return percentile(
    [...counts.values()].sort((a, b) => a - b),
    0.5,
  );
}

function pausesByBuild(pauses: MetricPoint[]): PauseEvidence['builds'] {
  const counts = new Map<string, number>();

  for (const { attributes } of pauses) {
    const version = String(attributes['service.version'] ?? 'no version');

    counts.set(version, (counts.get(version) ?? 0) + 1);
  }

  return [...counts]
    .map(([version, count]) => ({ version, pauses: count }))
    .sort((a, b) => b.pauses - a.pauses);
}

function pauseFinding(
  channel: string,
  name: string,
  { pauses, ...group }: PauseGroup,
  usualBefore: number,
): ChangeFinding {
  const lengths = pauses.map((p) => p.value).sort((a, b) => a - b);
  const p95 = percentile(lengths, 0.95);
  const { action, rendering } = group;

  const around = action
    ? ` around ${action.name}: ${pct(action.pausedShare)} of the times it happened`
    : ', with no action that stands out';

  const [drawn] = rendering;

  // Traits that go together say it better: `surface=conversation, phase=mount`.
  const together = rendering
    .flatMap((t) => (t.pauses === drawn?.pauses ? t.value : []))
    .slice(0, 2);

  const drawing = drawn ? `, drawing ${together.join(', ')} in ${drawn.pauses} of them` : '';

  return {
    kind: 'blocked',
    channel,
    name,
    summary: `${name} reached ${PAUSE_MS} ms ${pauses.length} times (p95 ${ms(p95)})${around}${drawing}`,
    count: pauses.length,
    p50: percentile(lengths, 0.5),
    p95,
    worst: lengths.at(-1) ?? 0,
    totalMs: Math.round(lengths.reduce((sum, value) => sum + value, 0)),
    usualBefore,
    lastSeen: Math.max(...pauses.map((p) => Math.round(p.timeMs))),
    builds: pausesByBuild(pauses),
    ...group,
  };
}

/** The pauses of one metric in the window, one finding per action. */
async function pauseFindings(
  store: TelemetryStore,
  { channel, name }: SpanProfile,
  window: TimeRange,
  baseline: TimeRange,
): Promise<{ findings: ChangeFinding[]; note?: string }> {
  const { samples } = await store.metricPointsSince(channel, name, baseline.since);

  const pauses = samples.filter(
    (p) => p.name === name && p.value >= PAUSE_MS && p.timeMs <= window.until,
  );

  const recent = pauses.filter((p) => p.timeMs >= window.since);

  if (recent.length < MIN_PAUSES) return { findings: [] };

  const around = await store.occurrences({ ...window, channel }, BUCKET_MS, bucketsNear(recent));
  const renderNames = around.names.filter((n) => n.source === 'metric' && isRenderMetric(n.name));

  const renders = await Promise.all(
    renderNames.map((n) => store.metricPointsSince(channel, n.name, window.since)),
  );

  const earlier = pauses.filter((p) => p.timeMs < window.since);
  const usual = usualPauses(earlier, baseline.until, window.until - window.since);

  const groups = groupPauses(
    recent,
    around,
    renders.flatMap((r) => r.samples),
  );

  const moments = new Set(recent.map((p) => p.timeMs)).size;

  return {
    findings: groups.map((group) => pauseFinding(channel, name, group, usual)),
    // Transports up to 0.3.1 give every metric the time of its batch.
    note:
      moments < recent.length * DISTINCT_MOMENTS
        ? `${channel} stamps its metrics when it sends them, not when they happen: "around" in its blocked findings means within the same few seconds. Update its transport.`
        : undefined,
  };
}

const KIND_ORDER = [
  'new-error',
  'span-failing',
  'more-errors',
  'blocked',
  'span-slower',
  'metric-slower',
] as const;

export async function detectChanges(
  store: TelemetryStore,
  { now, windowMinutes, baselineDays, channel, limit }: ChangeOptions,
): Promise<ChangeReport> {
  const windowMs = windowMinutes * MINUTE_MS;
  const window: TimeRange = { channel, since: now - windowMs, until: now };

  const baseline: TimeRange = {
    channel,
    since: window.since - baselineDays * DAY_MS,
    until: window.since - 1,
  };

  const activity = await store.activity(window);
  const past = await store.activity(baseline);

  // Less history than one window says nothing about what is usual.
  const known = new Set(
    past.filter((a) => a.firstSeen <= window.since - windowMs).map((a) => a.channel),
  );

  const recentErrors = await store.errorLogs(window);
  const pastErrors = await store.errorLogs(baseline);
  const recentSpans = await store.spanProfiles(window, windowMs);
  const pastSpans = await store.spanProfiles(baseline, windowMs);
  const recentGauges = await store.gaugeProfiles(window, windowMs);
  const pastGauges = await store.gaugeProfiles(baseline, windowMs);

  const judged = <T extends { channel: string }>(rows: T[]) =>
    rows.filter((r) => known.has(r.channel));

  const all = [
    ...errorFindings(judged(recentErrors.samples), pastErrors.samples, baseline, windowMs),
    ...spanFindings(judged(recentSpans), pastSpans),
    ...slowerGauges(judged(recentGauges), pastGauges),
  ];

  // Against a limit, not against the history: a channel without one is judged too.
  const pauseNotes: string[] = [];

  for (const profile of recentGauges.filter((p) => isPauseMetric(p.name))) {
    const { findings: blocked, note } = await pauseFindings(store, profile, window, baseline);

    all.push(...blocked);

    if (note) pauseNotes.push(note);
  }

  const findings = KIND_ORDER.flatMap((kind) => all.filter((f) => f.kind === kind));

  return {
    window,
    baseline,
    activity,
    notJudged: activity.map((a) => a.channel).filter((name) => !known.has(name)),
    findings: findings.slice(0, limit),
    omitted: Math.max(0, findings.length - limit),
    notes: [...truncationNotes(recentErrors, pastErrors), ...pauseNotes],
  };
}
