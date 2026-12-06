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
  minSamples: 6,
};

export type MonitorRule = 'memory-high' | 'memory-spike' | 'memory-floor-rising' | 'main-thread-busy';

export interface MonitorFinding {
  rule: MonitorRule;
  /** What the finding is about: `renderer pid 15184`, or a tab's address. */
  subject: string;
  message: string;
  evidence: Record<string, number>;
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
function seriesBy(samples: MonitorSample[], name: string, key: string): Map<string, MonitorSample[]> {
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

function processFindings(samples: MonitorSample[], thresholds: MonitorThresholds): MonitorFinding[] {
  const findings: MonitorFinding[] = [];

  for (const [pid, series] of seriesBy(samples, 'chrome.process.private_bytes', 'pid')) {
    const last = series.at(-1)!;
    const kind = String(last.attributes.kind ?? 'process');

    // The browser and utility processes are small and steady; a tab's memory
    // lives in its renderer, and its canvases and layers in the GPU process.
    if (kind !== 'renderer' && kind !== 'gpu') continue;

    const subject = `${kind} pid ${pid}`;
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

    if (values.length < thresholds.minSamples) continue;

    // The low point of a stretch is what stays after a collection: a rise
    // between two readings is often garbage not yet collected, a rising low is growth.
    const third = Math.floor(values.length / 3);
    const earlyLow = Math.min(...values.slice(0, third));
    const lateLow = Math.min(...values.slice(-third));
    const rise = lateLow - earlyLow;

    if (rise > thresholds.risingBytes && rise > earlyLow * (thresholds.risingPct / 100)) {
      findings.push({
        rule: 'memory-floor-rising',
        subject,
        message: `The low point of ${subject} rose from ${megabytes(earlyLow)} to ${megabytes(lateLow)}.`,
        evidence: { earlyLowBytes: earlyLow, lateLowBytes: lateLow, samples: values.length },
      });
    }
  }

  return findings;
}

function pageFindings(samples: MonitorSample[], thresholds: MonitorThresholds): MonitorFinding[] {
  const findings: MonitorFinding[] = [];
  const animations = seriesBy(samples, 'chrome.page.running_animations', 'target');

  for (const [target, series] of seriesBy(samples, 'chrome.page.main_thread_busy_ratio', 'target')) {
    if (series.length < thresholds.minSamples) continue;

    // The median: a tab that is busy through the whole window, not one burst of work.
    const busy = median(series.map((sample) => sample.value));

    if (busy <= thresholds.busyRatio) continue;

    const subject = String(series.at(-1)!.attributes.page ?? target);
    const evidence: Record<string, number> = { busyRatio: busy, samples: series.length };
    const running = animations.get(target);
    let detail = '';

    if (running && running.length > 0) {
      evidence.runningAnimations = median(running.map((sample) => sample.value));
      detail = ` with ${evidence.runningAnimations} animations running`;
    }

    findings.push({
      rule: 'main-thread-busy',
      subject,
      message: `The main thread of ${subject} was ${Math.round(busy * 100)}% busy through the window${detail}.`,
      evidence,
    });
  }

  return findings;
}

export function evaluateMonitor(
  samples: MonitorSample[],
  thresholds: MonitorThresholds = DEFAULT_THRESHOLDS,
): MonitorFinding[] {
  return [...processFindings(samples, thresholds), ...pageFindings(samples, thresholds)];
}
