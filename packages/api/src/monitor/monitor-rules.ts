/**
 * Reads the samples `abbacchio monitor chrome` stored and says what looks
 * wrong in them. Pure: the caller supplies the samples of one time window.
 */

export interface MonitorSample {
  name: string;
  timeMs: number;
  value: number;
  attributes: Record<string, string | number | boolean>;
}

export interface MonitorThresholds {
  /** A process holding more than this is reported. */
  highBytes: number;
  /** A process whose memory moved by more than this inside the window is reported. */
  spikeBytes: number;
  /** How far the low point of a process must climb, in bytes and in percent, to count as growth. */
  risingBytes: number;
  risingPct: number;
  /** A tab whose main thread is busier than this through the window is reported. */
  busyRatio: number;
  /** A tab with a frame that blocked its main thread for this many milliseconds is reported. */
  blockMs: number;
  /** Readings a series needs before a trend is claimed from it. */
  minSamples: number;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export const DEFAULT_THRESHOLDS: MonitorThresholds = {
  highBytes: 2 * GIB,
  spikeBytes: 800 * MIB,
  risingBytes: 200 * MIB,
  risingPct: 20,
  busyRatio: 0.25,
  blockMs: 500,
  minSamples: 6,
};

export type MonitorRule =
  | 'memory-high'
  | 'memory-spike'
  | 'memory-floor-rising'
  | 'main-thread-busy'
  | 'main-thread-blocked';

export interface MonitorFinding {
  rule: MonitorRule;
  /** What the finding is about: `renderer pid 15184`, or a tab's address. */
  subject: string;
  message: string;
  evidence: Record<string, number>;
  /** What the finding is made of, one line each: animation names, the functions of a block. */
  details?: string[];
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / MIB).toLocaleString('en-US')} MB`;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Values of one metric, oldest first, per value of `key`. */
function seriesBy(
  samples: MonitorSample[],
  name: string,
  key: string,
): Map<string, MonitorSample[]> {
  const series = new Map<string, MonitorSample[]>();

  for (const sample of samples) {
    if (sample.name !== name) continue;

    const id = String(sample.attributes[key] ?? '');
    const list = series.get(id);

    if (list) list.push(sample);
    else series.set(id, [sample]);
  }

  for (const list of series.values()) list.sort((a, b) => a.timeMs - b.timeMs);

  return series;
}

function memoryLevelFindings(
  subject: string,
  series: MonitorSample[],
  thresholds: MonitorThresholds,
): MonitorFinding[] {
  const findings: MonitorFinding[] = [];
  const last = series.at(-1)!;
  const values = series.map((sample) => sample.value);
  const low = Math.min(...values);
  const high = Math.max(...values);

  if (last.value > thresholds.highBytes) {
    findings.push({
      rule: 'memory-high',
      subject,
      message: `${subject} holds ${megabytes(last.value)}, above ${megabytes(thresholds.highBytes)}.`,
      evidence: { bytes: last.value, thresholdBytes: thresholds.highBytes },
    });
  }

  if (high - low > thresholds.spikeBytes) {
    findings.push({
      rule: 'memory-spike',
      subject,
      message: `${subject} moved between ${megabytes(low)} and ${megabytes(high)} in the window.`,
      evidence: { lowBytes: low, highBytes: high, samples: values.length },
    });
  }

  return findings;
}

function risingFloorFindings(
  subject: string,
  values: number[],
  thresholds: MonitorThresholds,
): MonitorFinding[] {
  if (values.length < thresholds.minSamples) return [];

  // The low point of a stretch is what stays after a collection: a rise
  // between two readings is often garbage not yet collected, a rising low is growth.
  const third = Math.floor(values.length / 3);
  const earlyLow = Math.min(...values.slice(0, third));
  const lateLow = Math.min(...values.slice(-third));
  const rise = lateLow - earlyLow;
  const rising = rise > thresholds.risingBytes && rise > earlyLow * (thresholds.risingPct / 100);

  if (!rising) return [];

  return [
    {
      rule: 'memory-floor-rising',
      subject,
      message: `The low point of ${subject} rose from ${megabytes(earlyLow)} to ${megabytes(lateLow)}.`,
      evidence: { earlyLowBytes: earlyLow, lateLowBytes: lateLow, samples: values.length },
    },
  ];
}

function processFindings(
  samples: MonitorSample[],
  thresholds: MonitorThresholds,
): MonitorFinding[] {
  const findings: MonitorFinding[] = [];

  for (const [pid, series] of seriesBy(samples, 'chrome.process.private_bytes', 'pid')) {
    const kind = String(series.at(-1)!.attributes.kind ?? 'process');

    // The browser and utility processes are small and steady; a tab's memory
    // lives in its renderer, and its canvases and layers in the GPU process.
    if (kind !== 'renderer' && kind !== 'gpu') continue;

    const subject = `${kind} pid ${pid}`;
    const values = series.map((sample) => sample.value);

    findings.push(
      ...memoryLevelFindings(subject, series, thresholds),
      ...risingFloorFindings(subject, values, thresholds),
    );
  }

  return findings;
}

/** The samples of a series taken at its last reading. */
function lastReading(series: MonitorSample[] | undefined): MonitorSample[] {
  const last = series?.at(-1);

  return last && series ? series.filter((sample) => sample.timeMs === last.timeMs) : [];
}

/** The median of a series' values, when it has any. */
function seriesMedian(series: MonitorSample[] | undefined): number | undefined {
  return series && series.length > 0 ? median(series.map((sample) => sample.value)) : undefined;
}

/** The series a busy tab is explained with, each by target. */
interface BusyContext {
  animations: Map<string, MonitorSample[]>;
  outOfView: Map<string, MonitorSample[]>;
  byName: Map<string, MonitorSample[]>;
  script: Map<string, MonitorSample[]>;
}

/** Adds the tab's animations to the evidence. Returns what the message says of them. */
function animationsClause(
  evidence: Record<string, number>,
  running: MonitorSample[] | undefined,
  hidden: MonitorSample[] | undefined,
): string {
  const runningAnimations = seriesMedian(running);

  if (runningAnimations === undefined) return '';

  evidence.runningAnimations = runningAnimations;

  const clause = ` with ${runningAnimations} animations running`;
  const animationsOutOfView = seriesMedian(hidden);

  if (animationsOutOfView === undefined) return clause;

  evidence.animationsOutOfView = animationsOutOfView;

  return animationsOutOfView > 0 ? `${clause}, ${animationsOutOfView} of them out of view` : clause;
}

/** Adds the tab's share of JavaScript to the evidence. Returns what the message says of it. */
function scriptClause(
  evidence: Record<string, number>,
  scriptSeries: MonitorSample[] | undefined,
  busy: number,
): string {
  const scriptRatio = seriesMedian(scriptSeries);

  if (scriptRatio === undefined) return '';

  evidence.scriptRatio = scriptRatio;

  // Busy with little JavaScript: the browser is drawing frames, which is what a running animation asks for.
  return scriptRatio < busy / 3
    ? ` JavaScript is ${Math.round(scriptRatio * 100)}% of the time: the rest is the browser` +
        " drawing frames (style, layout, paint), not the page's code."
    : '';
}

function animationDetails(byName: MonitorSample[] | undefined): string[] {
  return lastReading(byName)
    .sort((a, b) => b.value - a.value)
    .map(
      (sample) =>
        `${sample.value} × ${String(sample.attributes.animation)}` +
        (sample.attributes.where === 'out-of-view' ? ' out of view' : ' in view'),
    );
}

function busyFinding(
  target: string,
  series: MonitorSample[],
  thresholds: MonitorThresholds,
  context: BusyContext,
): MonitorFinding | undefined {
  if (series.length < thresholds.minSamples) return undefined;

  // The median: a tab that is busy through the whole window, not one burst of work.
  const busy = median(series.map((sample) => sample.value));

  if (busy <= thresholds.busyRatio) return undefined;

  const subject = String(series.at(-1)!.attributes.page ?? target);
  const evidence: Record<string, number> = { busyRatio: busy, samples: series.length };

  const message =
    `The main thread of ${subject} was ${Math.round(busy * 100)}% busy through the window` +
    animationsClause(evidence, context.animations.get(target), context.outOfView.get(target)) +
    '.' +
    scriptClause(evidence, context.script.get(target), busy);

  const details = animationDetails(context.byName.get(target));
  const finding: MonitorFinding = { rule: 'main-thread-busy', subject, message, evidence };

  if (details.length > 0) finding.details = details;

  return finding;
}

function busyFindings(samples: MonitorSample[], thresholds: MonitorThresholds): MonitorFinding[] {
  const findings: MonitorFinding[] = [];

  const context: BusyContext = {
    animations: seriesBy(samples, 'chrome.page.running_animations', 'target'),
    outOfView: seriesBy(samples, 'chrome.page.animations_out_of_view', 'target'),
    byName: seriesBy(samples, 'chrome.page.animations_by_name', 'target'),
    script: seriesBy(samples, 'chrome.page.script_ratio', 'target'),
  };

  for (const [target, series] of seriesBy(
    samples,
    'chrome.page.main_thread_busy_ratio',
    'target',
  )) {
    const finding = busyFinding(target, series, thresholds, context);

    if (finding) findings.push(finding);
  }

  return findings;
}

function milliseconds(ms: number): string {
  return `${Math.round(ms).toLocaleString('en-US')} ms`;
}

/**
 * A tab's longest frames, as the page reported them, with the functions the
 * CPU profile of the same reading found in its longest block.
 */
function blockFindings(samples: MonitorSample[], thresholds: MonitorThresholds): MonitorFinding[] {
  const findings: MonitorFinding[] = [];
  const functions = seriesBy(samples, 'chrome.profile.block_function_ms', 'target');

  for (const [target, series] of seriesBy(samples, 'chrome.page.longest_frame_ms', 'target')) {
    const blocks = series.filter((sample) => sample.value >= thresholds.blockMs);

    if (blocks.length === 0) continue;

    const longestFirst = [...blocks].sort((a, b) => b.value - a.value);
    const worst = longestFirst[0]!;
    const subject = String(worst.attributes.page ?? target);
    const ofTab = functions.get(target) ?? [];

    // A profile's functions are stored in the same reading as its frame. The
    // longest frame may have none (no profile was running yet, or it could not
    // be read): then the longest frame that has them is the one described.
    const profiled = longestFirst.find((block) =>
      ofTab.some((sample) => sample.timeMs === block.timeMs),
    );

    const stored = ofTab
      .filter((sample) => sample.timeMs === profiled?.timeMs)
      .sort((a, b) => b.value - a.value);

    const line = (sample: MonitorSample) =>
      `${String(sample.attributes.function)} (${String(sample.attributes.source)}:${String(sample.attributes.line)}) ${milliseconds(sample.value)}`;

    const details = [
      ...stored
        .filter((sample) => sample.attributes.role === 'work')
        .map((sample) => `work: ${line(sample)}`),
      ...stored
        .filter((sample) => sample.attributes.role === 'caller')
        .map((sample) => `under: ${line(sample)}`),
    ];

    const finding: MonitorFinding = {
      rule: 'main-thread-blocked',
      subject,
      message:
        `A frame of ${subject} blocked its main thread for ${milliseconds(worst.value)} in the reading of ` +
        `${new Date(worst.timeMs).toISOString()}` +
        (blocks.length > 1
          ? `; ${blocks.length} readings of the window had a frame over ${milliseconds(thresholds.blockMs)}.`
          : '.'),
      evidence: {
        blockMs: worst.value,
        atMs: worst.timeMs,
        readingsWithBlock: blocks.length,
        readings: series.length,
      },
    };

    if (profiled && profiled !== worst) {
      details.unshift(
        `of the ${milliseconds(profiled.value)} frame read at ${new Date(profiled.timeMs).toISOString()}:`,
      );
    }

    if (details.length > 0) finding.details = details;

    findings.push(finding);
  }

  return findings;
}

function pageFindings(samples: MonitorSample[], thresholds: MonitorThresholds): MonitorFinding[] {
  return [...busyFindings(samples, thresholds), ...blockFindings(samples, thresholds)];
}

/** What the samples cover, so that "nothing found" is not read as "nothing wrong" where nothing was read. */
export interface MonitorCoverage {
  /** Per-tab counters were sampled (the monitor has the browser's debugging port). */
  tabs: boolean;
  /** Long frames were read and CPU profiles taken of them (`--profile`). */
  profiles: boolean;
}

export function monitorCoverage(samples: MonitorSample[]): MonitorCoverage {
  let tabs = false;
  let profiles = false;

  for (const sample of samples) {
    if (sample.name.startsWith('chrome.page.')) tabs = true;

    if (sample.name === 'chrome.page.longest_frame_ms') profiles = true;

    if (tabs && profiles) break;
  }

  return { tabs, profiles };
}

export function evaluateMonitor(
  samples: MonitorSample[],
  thresholds: MonitorThresholds = DEFAULT_THRESHOLDS,
): MonitorFinding[] {
  return [...processFindings(samples, thresholds), ...pageFindings(samples, thresholds)];
}
