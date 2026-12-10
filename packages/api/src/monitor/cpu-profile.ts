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

function nodeInfo(node: ProfileNode): NodeInfo {
  const name = node.callFrame?.functionName || '(anonymous)';
  const source = sourceLabel(node.callFrame?.url);
  const line = (node.callFrame?.lineNumber ?? -1) + 1;

  return {
    kind: sampleKind(name),
    key: `${name}\n${source}\n${line}`,
    own: source.startsWith('/') && !source.includes('/node_modules/'),
    frame: { function: name, source, line },
  };
}

function linkChildren(nodes: Map<number, NodeInfo>, node: ProfileNode): void {
  for (const child of node.children ?? []) {
    const info = nodes.get(child);

    if (info) info.parent = node.id;
  }
}

function indexNodes(profile: CpuProfile): Map<number, NodeInfo> {
  const nodes = new Map<number, NodeInfo>();
  const list = profile.nodes ?? [];

  for (const node of list) nodes.set(node.id, nodeInfo(node));

  for (const node of list) linkChildren(nodes, node);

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

/** The time of one sample, added to each of the page's own functions on its stack. */
function addCallers(
  nodes: Map<number, NodeInfo>,
  leaf: NodeInfo,
  micros: number,
  callers: Map<string, number>,
  frames: Map<string, Omit<ProfileFunction, 'ms'>>,
): void {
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

function describeBlock(
  profile: CpuProfile,
  nodes: Map<number, NodeInfo>,
  run: SampleRun,
  top: number,
): ProfileBlock {
  const self = new Map<string, number>();
  const callers = new Map<string, number>();
  const frames = new Map<string, Omit<ProfileFunction, 'ms'>>();
  let duration = 0;

  for (let i = run.from; i < run.to; i++) {
    const micros = profile.timeDeltas![i] ?? 0;
    const leaf = nodes.get(profile.samples![i]!);

    duration += micros;

    if (!leaf) continue;

    frames.set(leaf.key, leaf.frame);
    self.set(leaf.key, (self.get(leaf.key) ?? 0) + micros);
    addCallers(nodes, leaf, micros, callers, frames);
  }

  return {
    startMs: Math.round(run.startMicros / 1000),
    durationMs: Math.round(duration / 1000),
    self: ranked(self, frames, top),
    callers: ranked(callers, frames, top),
  };
}

/** A run of samples with none of them idle. */
interface SampleRun {
  from: number;
  /** The sample after the last one of the run. */
  to: number;
  micros: number;
  startMicros: number;
}

interface SampleScan {
  totals: Record<SampleKind, number>;
  elapsed: number;
  /** The longest run. */
  best?: SampleRun;
}

/** Ends the open run at `to`, keeping it when it is the longest so far. */
function closeRun(scan: SampleScan, run: SampleRun | undefined, to: number): undefined {
  if (run && (!scan.best || run.micros > scan.best.micros)) scan.best = { ...run, to };

  return undefined;
}

function extendRun(run: SampleRun | undefined, at: number, scan: SampleScan, micros: number) {
  const open = run ?? { from: at, to: at, micros: 0, startMicros: scan.elapsed };

  open.micros += micros;

  return open;
}

/** What one sample was doing, and for how long. */
function readSample(profile: CpuProfile, nodes: Map<number, NodeInfo>, at: number) {
  // The first sample carries the time the profiler took to start, which
  // freezes the thread and is the monitor's doing, not the page's.
  if (at === 0) return { micros: 0, kind: 'idle' as const };

  const node = nodes.get(profile.samples?.[at] ?? -1);

  return {
    micros: Math.max(0, profile.timeDeltas?.[at] ?? 0),
    kind: node?.kind ?? ('native' as const),
  };
}

function scanSamples(profile: CpuProfile, nodes: Map<number, NodeInfo>): SampleScan {
  const samples = profile.samples ?? [];
  const scan: SampleScan = { totals: { idle: 0, native: 0, script: 0 }, elapsed: 0 };
  let run: SampleRun | undefined;

  for (let i = 0; i < samples.length; i++) {
    const { micros, kind } = readSample(profile, nodes, i);

    scan.totals[kind] += micros;
    run = kind === 'idle' ? closeRun(scan, run, i) : extendRun(run, i, scan, micros);
    scan.elapsed += micros;
  }

  closeRun(scan, run, samples.length);

  return scan;
}

export function summarizeCpuProfile(
  profile: CpuProfile,
  options: ProfileSummaryOptions = {},
): ProfileSummary {
  const top = options.top ?? 6;
  const nodes = indexNodes(profile);
  const { totals, elapsed, best } = scanSamples(profile, nodes);

  const summary: ProfileSummary = {
    windowMs: Math.round(elapsed / 1000),
    idleMs: Math.round(totals.idle / 1000),
    scriptMs: Math.round(totals.script / 1000),
    nativeMs: Math.round(totals.native / 1000),
  };

  if (best) summary.longestBlock = describeBlock(profile, nodes, best, top);

  return summary;
}
