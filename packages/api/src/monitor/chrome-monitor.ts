/**
 * `abbacchio monitor chrome`: samples a browser from outside the page and
 * stores what it reads as metrics, so a spike can be studied after the fact.
 *
 * Two sources, each optional at run time:
 *   - the operating system, for every process's memory (always);
 *   - the DevTools Protocol, for each tab's counters (with `--cdp-port`).
 */

import {
  listPageTargets,
  pageLabel,
  PageSession,
  type AnimationReading,
  type LongFramesReading,
  type PageTarget,
} from './chrome-pages.js';
import { listChromeProcesses, type ChromeProcess } from './chrome-processes.js';
import { summarizeCpuProfile, type ProfileFunction, type ProfileSummary } from './cpu-profile.js';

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

    points.push({
      name: 'chrome.process.private_bytes',
      unit: 'By',
      value: proc.privateBytes,
      attributes,
    });
    points.push({
      name: 'chrome.process.working_set_bytes',
      unit: 'By',
      value: proc.workingSetBytes,
      attributes,
    });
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
  ['AnimationsOutOfView', 'chrome.page.animations_out_of_view', '{animation}'],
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
export function pagePoints(
  target: PageTarget,
  reading: CounterReading,
  previous?: CounterReading,
): MonitorPoint[] {
  const points: MonitorPoint[] = [];
  const attributes = { target: target.id, page: pageLabel(target.url) };

  for (const [counter, name, unit] of LEVELS) {
    const value = reading.counters[counter];

    if (value !== undefined) points.push({ name, unit, value, attributes });
  }

  if (!previous) return points;

  // Chrome's own clock when it sends one: it is read with the counters.
  const chromeSeconds = (reading.counters.Timestamp ?? NaN) - (previous.counters.Timestamp ?? NaN);

  const seconds = Number.isFinite(chromeSeconds)
    ? chromeSeconds
    : (reading.atMs - previous.atMs) / 1000;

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

/** The most frequent running animations by name, in and out of view. */
export function animationPoints(target: PageTarget, reading: AnimationReading): MonitorPoint[] {
  const points: MonitorPoint[] = [];
  const attributes = { target: target.id, page: pageLabel(target.url) };

  for (const entry of reading.names) {
    const inView = entry.running - entry.outOfView;

    for (const [where, value] of [
      ['in-view', inView],
      ['out-of-view', entry.outOfView],
    ] as const) {
      if (value <= 0) continue;

      points.push({
        name: 'chrome.page.animations_by_name',
        unit: '{animation}',
        value,
        attributes: { ...attributes, animation: entry.name, where },
      });
    }
  }

  return points;
}

/** A frame shorter than this is stored as a duration only: the profile is not read for it. */
const PROFILE_FRAME_MS = 200;

/**
 * A profile left running longer than this is started over, so that it does not
 * grow without limit in a tab that never blocks.
 */
const PROFILE_MAX_AGE_MS = 10 * 60_000;

/** The frames that blocked the main thread in one cycle: the longest, and how many. */
export function longFramePoints(target: PageTarget, frames: LongFramesReading): MonitorPoint[] {
  const attributes = { target: target.id, page: pageLabel(target.url) };

  return [
    { name: 'chrome.page.longest_frame_ms', unit: 'ms', value: frames.longestMs, attributes },
    { name: 'chrome.page.long_frames', unit: '{frame}', value: frames.count, attributes },
  ];
}

/**
 * The longest stretch a CPU profile shows the main thread going without a
 * pause, with the functions it went to.
 */
export function profilePoints(target: PageTarget, summary: ProfileSummary): MonitorPoint[] {
  const block = summary.longestBlock;

  if (!block) return [];

  const attributes = { target: target.id, page: pageLabel(target.url) };

  const points: MonitorPoint[] = [
    { name: 'chrome.profile.block_ms', unit: 'ms', value: block.durationMs, attributes },
  ];

  const functions: Array<[role: string, list: ProfileFunction[]]> = [
    ['work', block.self],
    ['caller', block.callers],
  ];

  for (const [role, list] of functions) {
    for (const entry of list) {
      if (entry.ms <= 0) continue;

      points.push({
        name: 'chrome.profile.block_function_ms',
        unit: 'ms',
        value: entry.ms,
        attributes: {
          ...attributes,
          role,
          function: entry.function.slice(0, 120),
          source: entry.source.slice(0, 200),
          line: entry.line,
        },
      });
    }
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
    resourceMetrics: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: channel } }] },
        scopeMetrics: [
          {
            scope: { name: 'abbacchio.monitor.chrome' },
            metrics: points.map((point) => ({
              name: point.name,
              unit: point.unit,
              gauge: {
                dataPoints: [
                  {
                    timeUnixNano,
                    asDouble: point.value,
                    attributes: otlpAttributes(point.attributes),
                  },
                ],
              },
            })),
          },
        ],
      },
    ],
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
  /**
   * Keep each tab's CPU profiler on and store, every cycle, the longest block
   * of its main thread with the functions it went to. Slows the tabs a little.
   */
  profile?: boolean;
  signal: AbortSignal;
  /** Called after every cycle with what happened, for the command's output. */
  report: (line: string) => void;
}

interface TrackedPage {
  session: PageSession;
  previous?: CounterReading;
}

/**
 * The frames that blocked the tab in the cycle that just ended and, when one
 * was long, what the CPU profile says of it. The profiler stays on between
 * cycles and is read only then: reading it starts it over, which freezes the
 * tab for a moment. A failure costs this cycle's reading, not the tab's counters.
 */
async function readProfile(target: PageTarget, session: PageSession): Promise<MonitorPoint[]> {
  try {
    const frames = await session.readLongFrames();

    if (!frames) return [];

    const points = longFramePoints(target, frames);

    if (frames.longestMs >= PROFILE_FRAME_MS) {
      const profile = await session.takeProfile();

      if (profile) points.push(...profilePoints(target, summarizeCpuProfile(profile)));
    } else if (session.profileAgeMs() > PROFILE_MAX_AGE_MS) {
      await session.takeProfile();
    } else {
      await session.startProfile();
    }

    return points;
  } catch {
    return [];
  }
}

/** Closes the connections of tabs that are gone or stopped answering. */
function dropClosedPages(pages: Map<string, TrackedPage>, targets: PageTarget[]): void {
  const open = new Set(targets.map((target) => target.id));

  for (const [id, page] of pages) {
    if (open.has(id) && !page.session.closed) continue;

    page.session.close();
    pages.delete(id);
  }
}

/** Reads one tab, connecting to it when this is its first cycle. */
async function readPage(
  options: ChromeMonitorOptions,
  pages: Map<string, TrackedPage>,
  target: PageTarget,
): Promise<MonitorPoint[]> {
  let page = pages.get(target.id);

  if (!page) {
    page = { session: await PageSession.open(target) };
    pages.set(target.id, page);
  }

  const reading = {
    atMs: Date.now(),
    counters: await page.session.readCounters(options.countAnimations),
  };

  const points = pagePoints(target, reading, page.previous);

  page.previous = reading;

  if (options.countAnimations && page.session.lastAnimations) {
    points.push(...animationPoints(target, page.session.lastAnimations));
  }

  if (options.profile) points.push(...(await readProfile(target, page.session)));

  return points;
}

/** Reads every open tab, keeping one connection per tab between cycles. */
async function readPages(
  options: ChromeMonitorOptions,
  pages: Map<string, TrackedPage>,
): Promise<MonitorPoint[]> {
  if (options.cdpPort === undefined) return [];

  const targets = await listPageTargets(options.cdpPort, options.signal);

  dropClosedPages(pages, targets);

  const points: MonitorPoint[] = [];

  for (const target of targets) {
    try {
      points.push(...(await readPage(options, pages, target)));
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

/** What one cycle read, and what went wrong reading it. */
interface CycleReading {
  points: MonitorPoint[];
  problems: string[];
  /** Processes found. */
  found: number;
}

function problem(source: string, failure: PromiseRejectedResult): string {
  return `${source}: ${String(failure.reason?.message ?? failure.reason)}`;
}

async function readSources(
  options: ChromeMonitorOptions,
  pages: Map<string, TrackedPage>,
): Promise<CycleReading> {
  const reading: CycleReading = { points: [], problems: [], found: 0 };

  const [processes, pagesRead] = await Promise.allSettled([
    listChromeProcesses(options.processName),
    readPages(options, pages),
  ]);

  if (processes.status === 'fulfilled') {
    reading.points.push(...processPoints(processes.value));
    reading.found = processes.value.length;
  } else {
    reading.problems.push(problem('processes', processes));
  }

  if (pagesRead.status === 'fulfilled') reading.points.push(...pagesRead.value);
  else reading.problems.push(problem('tabs', pagesRead));

  return reading;
}

/** Sends the points of a cycle. A failure is a problem of the cycle, not the monitor's end. */
async function sendPoints(options: ChromeMonitorOptions, reading: CycleReading): Promise<void> {
  if (reading.points.length === 0) return;

  try {
    await postMonitorPoints(options, reading.points, options.signal);
  } catch (error) {
    reading.problems.push(`send: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function runCycle(
  options: ChromeMonitorOptions,
  pages: Map<string, TrackedPage>,
): Promise<void> {
  const started = Date.now();
  const reading = await readSources(options, pages);

  if (options.signal.aborted) return;

  await sendPoints(options, reading);

  options.report(
    `${new Date(started).toISOString()}  processes=${reading.found} tabs=${pages.size} points=${reading.points.length}` +
      (reading.problems.length > 0 ? `  (${reading.problems.join('; ')})` : ''),
  );

  await sleep(Math.max(0, options.intervalMs - (Date.now() - started)), options.signal);
}

/**
 * Samples until the signal aborts. A failing source or a failing send is
 * reported and tried again on the next cycle: the monitor outlives a browser
 * restart and an Abbacchio restart.
 */
export async function runChromeMonitor(options: ChromeMonitorOptions): Promise<void> {
  const pages = new Map<string, TrackedPage>();

  try {
    while (!options.signal.aborted) await runCycle(options, pages);
  } finally {
    for (const page of pages.values()) page.session.close();
  }
}
