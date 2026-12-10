/**
 * Reduces a CPU profile of a tab (the DevTools Protocol's `Profiler.stop`
 * answer) to what a person asks of it: how long the main thread was blocked at
 * its worst, and which functions that time went to. Pure.
 */

export interface ProfileCallFrame {
  functionName?: string;
  url?: string;
  lineNumber?: number;
}

export interface ProfileNode {
  id: number;
  callFrame?: ProfileCallFrame;
  children?: number[];
}

/** A V8 CPU profile. Times are in microseconds. */
export interface CpuProfile {
  nodes?: ProfileNode[];
  startTime?: number;
  endTime?: number;
  /** The node the thread was in at each sample. */
  samples?: number[];
  /** Time since the sample before, one per sample. */
  timeDeltas?: number[];
}

export interface ProfileFunction {
  function: string;
  /** The script's path, without host, query or fragment. */
  source: string;
  /** 1-based, in the script as the browser loaded it (a bundle's line, not the source file's). */
  line: number;
  ms: number;
}

export interface ProfileBlock {
  /** Milliseconds from the start of the profile. */
  startMs: number;
  durationMs: number;
  /** Where the thread was when sampled: the functions doing the work. */
  self: ProfileFunction[];
  /** The page's own functions (not a dependency's) on the stack, by the time spent under them. */
  callers: ProfileFunction[];
}

export interface ProfileSummary {
  windowMs: number;
  idleMs: number;
  /** Running JavaScript, garbage collection included. */
  scriptMs: number;
  /** Busy outside JavaScript: style, layout, paint, the browser's own work. */
  nativeMs: number;
  /** The longest stretch without an idle sample. Absent when the thread never worked. */
  longestBlock?: ProfileBlock;
}

export interface ProfileSummaryOptions {
  /** Functions kept in each list. */
  top?: number;
}

type SampleKind = 'idle' | 'native' | 'script';

interface NodeInfo {
  kind: SampleKind;
  key: string;
  parent?: number;
  /** A function of the page, as opposed to a dependency's or the browser's. */
  own: boolean;
  frame: Omit<ProfileFunction, 'ms'>;
}

/** A script's path: no host, and no query or fragment, which may carry private values. */
export function sourceLabel(url: string | undefined): string {
  if (!url) return '(native)';

  try {
    const parsed = new URL(url);

    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.pathname
      : `${parsed.protocol}//`;
  } catch {
    return '(unknown)';
  }
}

function sampleKind(name: string): SampleKind {
  if (name === '(idle)') return 'idle';

  // `(program)` is the thread busy outside JavaScript; `(root)` is never sampled.
  if (name === '(program)' || name === '(root)') return 'native';

  return 'script';
}

function indexNodes(profile: CpuProfile): Map<number, NodeInfo> {
  const nodes = new Map<number, NodeInfo>();

  for (const node of profile.nodes ?? []) {
    const name = node.callFrame?.functionName || '(anonymous)';
    const source = sourceLabel(node.callFrame?.url);
    const line = (node.callFrame?.lineNumber ?? -1) + 1;

    nodes.set(node.id, {
      kind: sampleKind(name),
      key: `${name}\n${source}\n${line}`,
      own: source.startsWith('/') && !source.includes('/node_modules/'),
      frame: { function: name, source, line },
    });
  }

  for (const node of profile.nodes ?? []) {
    for (const child of node.children ?? []) {
      const info = nodes.get(child);

      if (info) info.parent = node.id;
    }
  }

  return nodes;
}

function ranked(
  times: Map<string, number>,
  frames: Map<string, Omit<ProfileFunction, 'ms'>>,
  top: number,
): ProfileFunction[] {
  return [...times]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([key, micros]) => ({ ...frames.get(key)!, ms: Math.round(micros / 1000) }));
}

function describeBlock(
  profile: CpuProfile,
  nodes: Map<number, NodeInfo>,
  from: number,
  to: number,
  startMicros: number,
  top: number,
): ProfileBlock {
  const self = new Map<string, number>();
  const callers = new Map<string, number>();
  const frames = new Map<string, Omit<ProfileFunction, 'ms'>>();
  let duration = 0;

  for (let i = from; i < to; i++) {
    const micros = profile.timeDeltas![i] ?? 0;
    const leaf = nodes.get(profile.samples![i]!);

    duration += micros;

    if (!leaf) continue;

    frames.set(leaf.key, leaf.frame);
    self.set(leaf.key, (self.get(leaf.key) ?? 0) + micros);

    // Each function once per sample, however many times it is on the stack.
    const seen = new Set<string>();

    for (
      let node: NodeInfo | undefined = leaf;
      node;
      node = node.parent === undefined ? undefined : nodes.get(node.parent)
    ) {
      if (!node.own || node.kind !== 'script' || seen.has(node.key)) continue;

      seen.add(node.key);
      frames.set(node.key, node.frame);
      callers.set(node.key, (callers.get(node.key) ?? 0) + micros);
    }
  }

  return {
    startMs: Math.round(startMicros / 1000),
    durationMs: Math.round(duration / 1000),
    self: ranked(self, frames, top),
    callers: ranked(callers, frames, top),
  };
}

export function summarizeCpuProfile(
  profile: CpuProfile,
  options: ProfileSummaryOptions = {},
): ProfileSummary {
  const top = options.top ?? 6;
  const nodes = indexNodes(profile);
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const totals: Record<SampleKind, number> = { idle: 0, native: 0, script: 0 };

  // The longest run of samples with none of them idle.
  // SAFETY: `closeRun` assigns it; without the cast the compiler narrows it to `undefined` below.
  let best = undefined as
    | { from: number; to: number; micros: number; startMicros: number }
    | undefined;

  let runFrom = -1;
  let runMicros = 0;
  let runStart = 0;
  let elapsed = 0;

  const closeRun = (to: number) => {
    if (runFrom >= 0 && (!best || runMicros > best.micros))
      best = { from: runFrom, to, micros: runMicros, startMicros: runStart };

    runFrom = -1;
    runMicros = 0;
  };

  for (let i = 0; i < samples.length; i++) {
    // The first sample carries the time the profiler took to start, which
    // freezes the thread and is the monitor's doing, not the page's.
    const micros = i === 0 ? 0 : Math.max(0, deltas[i] ?? 0);
    const kind = i === 0 ? 'idle' : (nodes.get(samples[i]!)?.kind ?? 'native');

    totals[kind] += micros;

    if (kind === 'idle') {
      closeRun(i);
    } else {
      if (runFrom < 0) {
        runFrom = i;
        runStart = elapsed;
      }

      runMicros += micros;
    }

    elapsed += micros;
  }

  closeRun(samples.length);

  const summary: ProfileSummary = {
    windowMs: Math.round(elapsed / 1000),
    idleMs: Math.round(totals.idle / 1000),
    scriptMs: Math.round(totals.script / 1000),
    nativeMs: Math.round(totals.native / 1000),
  };

  if (best)
    summary.longestBlock = describeBlock(profile, nodes, best.from, best.to, best.startMicros, top);

  return summary;
}
