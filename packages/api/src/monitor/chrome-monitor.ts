/**
 * `abbacchio monitor chrome`: samples a browser from outside the page and
 * stores what it reads as metrics, so a spike can be studied after the fact.
 *
 * Two sources, each optional at run time:
 *   - the operating system, for every process's memory (always);
 *   - the DevTools Protocol, for each tab's counters (with `--cdp-port`).
 */

import { listChromeProcesses, type ChromeProcess } from './chrome-processes.js';
import { listPageTargets, pageLabel, PageSession, type PageTarget } from './chrome-pages.js';

export const DEFAULT_MONITOR_CHANNEL = 'chrome-monitor';

export type MonitorAttributes = Record<string, string | number>;

export interface MonitorPoint {
  name: string;
  unit: string;
  value: number;
  attributes: MonitorAttributes;
}

export function processPoints(processes: ChromeProcess[]): MonitorPoint[] {
  const points: MonitorPoint[] = [];

  for (const proc of processes) {
    const attributes = { pid: proc.pid, kind: proc.kind };

    points.push({ name: 'chrome.process.private_bytes', unit: 'By', value: proc.privateBytes, attributes });
    points.push({ name: 'chrome.process.working_set_bytes', unit: 'By', value: proc.workingSetBytes, attributes });
  }

  return points;
}

/** A tab's counters as Chrome reports them, with the wall-clock time they were read at. */
export interface CounterReading {
  atMs: number;
  counters: Record<string, number>;
}

/** Counters that are a level: stored as read. */
const LEVELS: Array<[counter: string, name: string, unit: string]> = [
  ['JSHeapUsedSize', 'chrome.page.js_heap_used_bytes', 'By'],
  ['JSHeapTotalSize', 'chrome.page.js_heap_total_bytes', 'By'],
  ['Nodes', 'chrome.page.dom_nodes', '{node}'],
  ['JSEventListeners', 'chrome.page.event_listeners', '{listener}'],
  ['Animations', 'chrome.page.running_animations', '{animation}'],
];

/** Counters that only grow: stored as their change per second since the last reading. */
const RATES: Array<[counter: string, name: string, unit: string]> = [
  // Seconds of main-thread work per second: 0.3 is a main thread 30% busy.
  ['TaskDuration', 'chrome.page.main_thread_busy_ratio', '1'],
  ['ScriptDuration', 'chrome.page.script_ratio', '1'],
  ['LayoutDuration', 'chrome.page.layout_ratio', '1'],
  ['RecalcStyleDuration', 'chrome.page.style_recalc_ratio', '1'],
  ['LayoutCount', 'chrome.page.layouts_per_second', '1/s'],
  ['RecalcStyleCount', 'chrome.page.style_recalcs_per_second', '1/s'],
];

/**
 * @param previous The reading before this one, when there is one. Without it
 * (the first reading of a tab) only the levels are stored.
 */
export function pagePoints(target: PageTarget, reading: CounterReading, previous?: CounterReading): MonitorPoint[] {
  const points: MonitorPoint[] = [];
  const attributes = { target: target.id, page: pageLabel(target.url) };

  for (const [counter, name, unit] of LEVELS) {
    const value = reading.counters[counter];

    if (value !== undefined) points.push({ name, unit, value, attributes });
  }

  if (!previous) return points;

  // Chrome's own clock when it sends one: it is read with the counters.
  const chromeSeconds = (reading.counters.Timestamp ?? NaN) - (previous.counters.Timestamp ?? NaN);
  const seconds = Number.isFinite(chromeSeconds) ? chromeSeconds : (reading.atMs - previous.atMs) / 1000;

  if (!(seconds > 0)) return points;

  for (const [counter, name, unit] of RATES) {
    const now = reading.counters[counter];
    const before = previous.counters[counter];

    // A smaller value means the counter started over (a navigation): no rate this time.
    if (now === undefined || before === undefined || now < before) continue;

    points.push({ name, unit, value: (now - before) / seconds, attributes });
  }

  return points;
}

function otlpAttributes(attributes: MonitorAttributes) {
  return Object.entries(attributes).map(([key, value]) => ({
    key,
    value: Number.isInteger(value) ? { intValue: String(value) } : { stringValue: String(value) },
  }));
}

/** An OTLP/HTTP JSON metrics request with every point as a gauge. */
export function toOtlpMetrics(points: MonitorPoint[], channel: string, atMs: number) {
  const timeUnixNano = `${Math.round(atMs)}000000`;

  return {
    resourceMetrics: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: channel } }] },
      scopeMetrics: [{
        scope: { name: 'abbacchio.monitor.chrome' },
        metrics: points.map((point) => ({
          name: point.name,
          unit: point.unit,
          gauge: {
            dataPoints: [{ timeUnixNano, asDouble: point.value, attributes: otlpAttributes(point.attributes) }],
          },
        })),
      }],
    }],
  };
}

export interface ChromeMonitorOptions extends MonitorDestination {
  intervalMs: number;
  /** Executable name without extension: `chrome`, `msedge`. */
  processName: string;
  /** The browser's `--remote-debugging-port`; undefined reads processes only. */
  cdpPort?: number;
  /** Count running animations by evaluating one expression in each tab. */
  countAnimations: boolean;
  signal: AbortSignal;
  /** Called after every cycle with what happened, for the command's output. */
  report: (line: string) => void;
}

interface TrackedPage {
  session: PageSession;
  previous?: CounterReading;
}

/** Reads every open tab, keeping one connection per tab between cycles. */
async function readPages(
  options: ChromeMonitorOptions,
  pages: Map<string, TrackedPage>,
): Promise<MonitorPoint[]> {
  if (options.cdpPort === undefined) return [];

  const targets = await listPageTargets(options.cdpPort, options.signal);
  const open = new Set(targets.map((target) => target.id));

  for (const [id, page] of pages) {
    if (open.has(id) && !page.session.closed) continue;

    page.session.close();
    pages.delete(id);
  }

  const points: MonitorPoint[] = [];

  for (const target of targets) {
    try {
      let page = pages.get(target.id);

      if (!page) {
        page = { session: await PageSession.open(target) };
        pages.set(target.id, page);
      }

      const reading = { atMs: Date.now(), counters: await page.session.readCounters(options.countAnimations) };

      points.push(...pagePoints(target, reading, page.previous));
      page.previous = reading;
    } catch {
      // A tab that closed or stopped answering: drop it, and connect again next cycle.
      pages.get(target.id)?.session.close();
      pages.delete(target.id);
    }
  }

  return points;
}

/** Where a monitor's points go. */
export interface MonitorDestination {
  /** Abbacchio's address, e.g. `http://localhost:4000`. */
  url: string;
  apiKey?: string;
  channel: string;
}

/** Stores points in Abbacchio as metrics read now. */
export async function postMonitorPoints(
  destination: MonitorDestination,
  points: MonitorPoint[],
  signal?: AbortSignal,
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  if (destination.apiKey) headers['X-API-KEY'] = destination.apiKey;

  const response = await fetch(`${destination.url}/v1/metrics`, {
    method: 'POST',
    headers,
    body: JSON.stringify(toOtlpMetrics(points, destination.channel, Date.now())),
    signal,
  });

  if (!response.ok) throw new Error(`Abbacchio answered ${response.status} to the metrics`);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();

    const timer = setTimeout(done, ms);

    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }

    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Samples until the signal aborts. A failing source or a failing send is
 * reported and tried again on the next cycle: the monitor outlives a browser
 * restart and an Abbacchio restart.
 */
export async function runChromeMonitor(options: ChromeMonitorOptions): Promise<void> {
  const pages = new Map<string, TrackedPage>();

  try {
    while (!options.signal.aborted) {
      const started = Date.now();
      const points: MonitorPoint[] = [];
      const problems: string[] = [];

      const [processes, pagesRead] = await Promise.allSettled([
        listChromeProcesses(options.processName),
        readPages(options, pages),
      ]);

      if (processes.status === 'fulfilled') points.push(...processPoints(processes.value));
      else problems.push(`processes: ${String(processes.reason?.message ?? processes.reason)}`);

      if (pagesRead.status === 'fulfilled') points.push(...pagesRead.value);
      else problems.push(`tabs: ${String(pagesRead.reason?.message ?? pagesRead.reason)}`);

      if (options.signal.aborted) break;

      if (points.length > 0) {
        try {
          await postMonitorPoints(options, points, options.signal);
        } catch (error) {
          problems.push(`send: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const found = processes.status === 'fulfilled' ? processes.value.length : 0;

      options.report(
        `${new Date(started).toISOString()}  processes=${found} tabs=${pages.size} points=${points.length}`
        + (problems.length > 0 ? `  (${problems.join('; ')})` : ''),
      );

      await sleep(Math.max(0, options.intervalMs - (Date.now() - started)), options.signal);
    }
  } finally {
    for (const page of pages.values()) page.session.close();
  }
}
