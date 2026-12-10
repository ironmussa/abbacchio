/**
 * Reads each tab's counters over the Chrome DevTools Protocol.
 *
 * Needs a browser started with `--remote-debugging-port`. The connection to a
 * tab stays open between readings: Chrome adds up a tab's task, script and
 * layout time only while a client has its Performance domain enabled.
 */

import { isString } from '../lib/guards.js';
import type { CpuProfile } from './cpu-profile.js';

export interface PageTarget {
  id: string;
  url: string;
  webSocketDebuggerUrl: string;
}

interface TargetRow {
  id?: string;
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

/** The tabs a debugging port offers. Workers, extensions and DevTools windows are left out. */
export async function listPageTargets(port: number, signal?: AbortSignal): Promise<PageTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });

  if (!response.ok) throw new Error(`debugging port ${port} answered ${response.status}`);

  // SAFETY: every field of a row is optional and checked below before it is used.
  const rows = (await response.json()) as TargetRow[];
  const targets: PageTarget[] = [];

  for (const row of rows) {
    if (row.type !== 'page' || !row.id || !row.webSocketDebuggerUrl) continue;

    const url = row.url ?? '';

    if (url.startsWith('devtools://') || url.startsWith('chrome-extension://')) continue;

    targets.push({ id: row.id, url, webSocketDebuggerUrl: row.webSocketDebuggerUrl });
  }

  return targets;
}

/** A page's address without its query or fragment, which may carry private values. */
export function pageLabel(url: string): string {
  try {
    const parsed = new URL(url);

    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? `${parsed.origin}${parsed.pathname}`
      : `${parsed.protocol}//`;
  } catch {
    return 'unknown';
  }
}

interface ProtocolReply {
  id?: number;
  method?: string;
  params?: { chunk?: string };
  result?: Record<string, unknown>;
  error?: { message?: string };
}

interface Pending {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** At most this many animations are placed on the page: placing one reads its element's box. */
const ANIMATIONS_PLACED = 300;
const ANIMATION_NAMES = 6;

/**
 * The running animations as JSON: how many, how many of them on an element
 * outside the window, and the most frequent names.
 */
const ANIMATION_READING = `(() => {
  const running = document.getAnimations().filter((a) => a.playState === 'running');
  const names = new Map();
  let outOfView = 0;
  for (const animation of running.slice(0, ${ANIMATIONS_PLACED})) {
    const name = animation.animationName || (animation.transitionProperty ? 'transition: ' + animation.transitionProperty : 'script');
    const element = animation.effect && animation.effect.target;
    let out = false;
    if (element && element.getBoundingClientRect) {
      const box = element.getBoundingClientRect();
      out = box.width === 0 || box.height === 0 || box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth;
    }
    if (out) outOfView++;
    const entry = names.get(name) || { name, running: 0, outOfView: 0 };
    entry.running++;
    if (out) entry.outOfView++;
    names.set(name, entry);
  }
  return JSON.stringify({
    running: running.length,
    outOfView,
    names: [...names.values()].sort((a, b) => b.running - a.running).slice(0, ${ANIMATION_NAMES}),
  });
})()`;

export interface AnimationName {
  name: string;
  running: number;
  outOfView: number;
}

export interface AnimationReading {
  running: number;
  /** Of the running ones, those on an element outside the window (or without a box). */
  outOfView: number;
  /** The most frequent names: a CSS animation's name, `transition: <property>`, or `script`. */
  names: AnimationName[];
}

/** Reads the text the page answered; undefined when it is not a reading. */
export function parseAnimationReading(value: string): AnimationReading | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }

  // SAFETY: every field is checked below before it is used.
  const reading = parsed as { running?: unknown; outOfView?: unknown; names?: unknown } | null;

  if (!reading || !Number.isFinite(reading.running)) return undefined;

  const names: AnimationName[] = [];

  for (const entry of Array.isArray(reading.names) ? reading.names.slice(0, ANIMATION_NAMES) : []) {
    // SAFETY: each field is checked on the next line.
    const { name, running, outOfView } = (entry ?? {}) as {
      name?: unknown;
      running?: unknown;
      outOfView?: unknown;
    };

    if (!isString(name) || !Number.isFinite(running)) continue;

    names.push({
      name: name.slice(0, 80),
      running: Number(running),
      outOfView: Number.isFinite(outOfView) ? Number(outOfView) : 0,
    });
  }

  return {
    running: Number(reading.running),
    outOfView: Number.isFinite(reading.outOfView) ? Number(reading.outOfView) : 0,
    names,
  };
}

/**
 * The frames that blocked the main thread since the last reading: the longest
 * one and how many. The first reading of a document installs one observer of
 * `long-animation-frame` entries and one global to count in; the browser's own
 * buffer of those entries stops at 200, so it cannot be read instead.
 */
const LONG_FRAMES_READING = `(() => {
  let state = globalThis.__abbacchioLongFrames;
  if (!state) {
    state = globalThis.__abbacchioLongFrames = { longest: 0, count: 0, supported: true, skipUntil: 0 };
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!(entry.blockingDuration > 0) || entry.startTime < state.skipUntil) continue;
          state.count++;
          if (entry.duration > state.longest) state.longest = entry.duration;
        }
      }).observe({ type: 'long-animation-frame' });
    } catch {
      state.supported = false;
    }
  }
  const reading = JSON.stringify({ longestMs: state.longest, count: state.count, supported: state.supported });
  state.longest = 0;
  state.count = 0;
  return reading;
})()`;

/**
 * Starting or stopping the profiler freezes the tab, and that frame is the
 * monitor's doing: counting it would read the profile again, and freeze again.
 * The page's count is told to stop before, and to go on from now after. If the
 * connection is lost in between, the count stays stopped until a profile
 * starts, rather than report the freeze.
 */
const LONG_FRAMES_HOLD = `(() => {
  const state = globalThis.__abbacchioLongFrames;
  if (state) state.skipUntil = Infinity;
})()`;

const LONG_FRAMES_RESUME = `(() => {
  const state = globalThis.__abbacchioLongFrames;
  if (state) state.skipUntil = performance.now();
})()`;

export interface LongFramesReading {
  /** Duration of the longest frame that blocked the main thread; 0 when there was none. */
  longestMs: number;
  count: number;
}

/** Reads the text the page answered; undefined when it is not a reading or the browser has no such entries. */
export function parseLongFramesReading(value: string): LongFramesReading | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }

  // SAFETY: every field is checked below before it is used.
  const reading = parsed as { longestMs?: unknown; count?: unknown; supported?: unknown } | null;

  if (
    !reading ||
    reading.supported !== true ||
    !Number.isFinite(reading.longestMs) ||
    !Number.isFinite(reading.count)
  ) {
    return undefined;
  }

  return {
    longestMs: Math.max(0, Number(reading.longestMs)),
    count: Math.max(0, Number(reading.count)),
  };
}

/** Microseconds between samples of the CPU profile: 1 ms resolves a block, and costs the tab little. */
const PROFILE_INTERVAL_MICROS = 1000;

/** A profile of half a minute of a busy tab is a few megabytes: allow for its transfer. */
const PROFILE_TIMEOUT_MS = 20_000;

/** One open connection to one tab. */
export class PageSession {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private onSnapshotChunk: ((chunk: string) => void) | undefined;
  private profileStartedAt: number | undefined;
  /** The animations of the last `readCounters(true)` or `readAnimations`. */
  lastAnimations: AnimationReading | undefined;
  closed = false;

  private constructor(
    private readonly socket: WebSocket,
    private readonly timeoutMs: number,
  ) {
    socket.addEventListener('message', (event) => this.receive(String(event.data)));
    socket.addEventListener('close', () => this.fail(new Error('connection closed')));
    socket.addEventListener('error', () => this.fail(new Error('connection error')));
  }

  static async open(target: PageTarget, timeoutMs = 5000): Promise<PageSession> {
    const socket = new WebSocket(target.webSocketDebuggerUrl);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out connecting to the tab')),
        timeoutMs,
      );

      socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('could not connect to the tab'));
        },
        { once: true },
      );
    });

    const session = new PageSession(socket, timeoutMs);

    await session.send('Performance.enable');

    return session;
  }

  /**
   * The tab's counters by Chrome's own names (`JSHeapUsedSize`, `Nodes`,
   * `TaskDuration`, `LayoutCount`, …), plus `Animations` when asked for.
   */
  async readCounters(countAnimations: boolean): Promise<Record<string, number>> {
    const counters: Record<string, number> = {};
    const reply = await this.send('Performance.getMetrics');
    // SAFETY: each entry's name and value are checked before they are stored.
    const metrics = (reply.metrics ?? []) as Array<{ name?: string; value?: number }>;

    for (const metric of metrics) {
      if (metric.name && Number.isFinite(metric.value))
        counters[metric.name] = Number(metric.value);
    }

    if (countAnimations) {
      const animations = await this.readAnimations();

      if (animations) {
        counters.Animations = animations.running;
        counters.AnimationsOutOfView = animations.outOfView;
      }
    }

    return counters;
  }

  /** The tab's running animations. Evaluates one expression in the page. */
  async readAnimations(): Promise<AnimationReading | undefined> {
    const evaluated = await this.send('Runtime.evaluate', {
      expression: ANIMATION_READING,
      returnByValue: true,
    });

    // SAFETY: the value is checked to be text here, and parseAnimationReading checks what it says.
    const value = (evaluated.result as { value?: unknown } | undefined)?.value;
    const reading = isString(value) ? parseAnimationReading(value) : undefined;

    this.lastAnimations = reading;

    return reading;
  }

  /**
   * The frames that blocked the tab's main thread since the last call.
   * Evaluates one expression in the page; undefined where the browser does
   * not report such frames.
   */
  async readLongFrames(): Promise<LongFramesReading | undefined> {
    const evaluated = await this.send('Runtime.evaluate', {
      expression: LONG_FRAMES_READING,
      returnByValue: true,
    });

    // SAFETY: the value is checked to be text here, and parseLongFramesReading checks what it says.
    const value = (evaluated.result as { value?: unknown } | undefined)?.value;

    return isString(value) ? parseLongFramesReading(value) : undefined;
  }

  /** Milliseconds the running profile covers; 0 when none is running. */
  profileAgeMs(now = Date.now()): number {
    return this.profileStartedAt === undefined ? 0 : now - this.profileStartedAt;
  }

  /**
   * Starts sampling the tab's main thread, unless it is being sampled already.
   * Starting freezes the tab for a moment (half a second for a large
   * development build), so a profile is left running rather than started over.
   */
  async startProfile(): Promise<void> {
    if (this.profileStartedAt !== undefined) return;

    await this.send('Profiler.enable');
    await this.send('Profiler.setSamplingInterval', { interval: PROFILE_INTERVAL_MICROS });
    await this.send('Runtime.evaluate', { expression: LONG_FRAMES_HOLD, returnByValue: true });
    await this.send('Profiler.start', {}, PROFILE_TIMEOUT_MS);
    this.profileStartedAt = Date.now();
    await this.send('Runtime.evaluate', { expression: LONG_FRAMES_RESUME, returnByValue: true });
  }

  /**
   * What the main thread did since the profile started, and starts the next
   * one. Undefined when no profile was running.
   */
  async takeProfile(): Promise<CpuProfile | undefined> {
    if (this.profileStartedAt === undefined) {
      await this.startProfile();

      return undefined;
    }

    this.profileStartedAt = undefined;
    await this.send('Runtime.evaluate', { expression: LONG_FRAMES_HOLD, returnByValue: true });

    const stopped = await this.send('Profiler.stop', {}, PROFILE_TIMEOUT_MS);

    await this.startProfile();

    // SAFETY: summarizeCpuProfile reads every field as optional.
    return stopped.profile as CpuProfile | undefined;
  }

  /**
   * Asks the tab for a snapshot of its JavaScript heap and hands over the
   * pieces of the file as they arrive. The tab is frozen while Chrome builds
   * the snapshot, and a large heap takes minutes, hence the separate timeout.
   */
  async takeHeapSnapshot(onChunk: (chunk: string) => void, timeoutMs: number): Promise<void> {
    this.onSnapshotChunk = onChunk;

    try {
      await this.send('HeapProfiler.enable');
      await this.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, timeoutMs);
    } finally {
      this.onSnapshotChunk = undefined;
    }
  }

  close(): void {
    this.fail(new Error('session closed'));
    this.socket.close();
  }

  private send(
    method: string,
    params: Record<string, string | number | boolean> = {},
    timeoutMs = this.timeoutMs,
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('session closed'));

    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  private receive(data: string): void {
    // SAFETY: every field of a reply is optional and checked below.
    const reply = JSON.parse(data) as ProtocolReply;

    if (reply.id === undefined) return this.receiveEvent(reply);

    const waiting = this.pending.get(reply.id);

    if (!waiting) return;

    this.pending.delete(reply.id);
    clearTimeout(waiting.timer);

    if (reply.error) waiting.reject(new Error(reply.error.message ?? 'protocol error'));
    else waiting.resolve(reply.result ?? {});
  }

  /** An event, not an answer. The only one read is a piece of a heap snapshot. */
  private receiveEvent(reply: ProtocolReply): void {
    if (reply.method !== 'HeapProfiler.addHeapSnapshotChunk') return;

    if (reply.params?.chunk !== undefined) this.onSnapshotChunk?.(reply.params.chunk);
  }

  private fail(error: Error): void {
    this.closed = true;

    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }

    this.pending.clear();
  }
}
