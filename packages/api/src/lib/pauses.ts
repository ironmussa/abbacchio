/**
 * Moments when an app stopped answering, grouped by what the user was doing.
 *
 * A browser or an event loop reports each block as one metric point, and
 * hundreds of points say nothing. The names of the spans and metrics recorded
 * around them do: an action that shows up near the blocks far more often than
 * chance explains is where to look. It is a lead, not a proven cause.
 */
import type { MetricPoint, Occurrences } from '../storage/store.js';

/** Above this a person notices the wait: the "good" limit of the INP web vital. */
export const PAUSE_MS = 200;

/** Pauses that make a finding. Fewer happen in any app. */
export const MIN_PAUSES = 5;

export const BUCKET_MS = 500;

/** `ui.long_frame`, `browser.longtask`, `long_animation_frame`, `nodejs.eventloop.delay`. */
const PAUSE_NAME =
  /(?:^|[._])(?:long_?(?:animation_?)?(?:frame|task)s?|event_?loop[._]?(?:lag|delay))/i;

/** Metrics of what was drawn. Drawing is part of the pause, not the action that led to it. */
const RENDER_NAME = /(?:^|[._])(?:react|render)/i;

/** How much more often than by chance an action must be near the pauses. */
const MIN_LIFT = 5;

const MAX_ACTIONS = 3;
const MAX_TRAITS = 3;

/** An attribute that holds for nearly all points tells none of them apart. */
const UNIVERSAL = 0.9;

export const isPauseMetric = (name: string) => PAUSE_NAME.test(name);
export const isRenderMetric = (name: string) => RENDER_NAME.test(name) && !isPauseMetric(name);

/** An attribute value shared by several pauses, such as `surface=conversation`. */
export interface Trait {
  value: string;
  pauses: number;
}

export interface PauseGroup {
  pauses: MetricPoint[];
  /** The span or metric that marks the action; absent when nothing stands out. */
  action?: {
    name: string;
    source: 'span' | 'metric';
    /** How many times more often it is near a pause than chance explains. */
    lift: number;
    /** Share of the times it happened, 0-1, that came with a pause. */
    pausedShare: number;
  };
  /** What the pauses' own attributes repeat. */
  traits: Trait[];
  /** What was being drawn, from the render metrics recorded during them. */
  rendering: Trait[];
}

/** The buckets a pause touches, with one bucket of margin at each side. A point is recorded at its end. */
function reach({ timeMs, value }: MetricPoint): number[] {
  const first = Math.floor((timeMs - value) / BUCKET_MS) - 1;
  const last = Math.floor(timeMs / BUCKET_MS) + 1;

  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** Every bucket near a pause: what the store has to look into. */
export function bucketsNear(pauses: MetricPoint[]): number[] {
  return [...new Set(pauses.flatMap(reach))];
}

interface Candidate {
  action: NonNullable<PauseGroup['action']>;
  near: MetricPoint[];
  score: number;
}

function candidate(
  { name, source, total, hits }: Occurrences['names'][number],
  active: number,
  pauses: MetricPoint[],
): Candidate | null {
  const buckets = new Set(hits);
  const near = pauses.filter((pause) => reach(pause).some((bucket) => buckets.has(bucket)));

  if (near.length < MIN_PAUSES) return null;

  const width = pauses.reduce((sum, pause) => sum + reach(pause).length, 0) / pauses.length;
  const byChance = Math.min(1, (total / active) * width);
  const recall = near.length / pauses.length;
  const lift = recall / byChance;

  if (lift < MIN_LIFT) return null;

  // Both matter: explaining many pauses, and rarely happening without one.
  const precision = hits.length / total;

  return {
    action: { name, source, lift: Math.round(lift), pausedShare: precision },
    near,
    score: (2 * precision * recall) / (precision + recall),
  };
}

/** The `key=value` pairs of a point. The build says nothing about a pause. */
const pairs = ({ attributes }: MetricPoint) =>
  Object.entries(attributes).flatMap(([key, value]) =>
    value === '' || key.startsWith('service.') ? [] : `${key}=${value}`,
  );

function countPairs(sets: Iterable<string>[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const values of sets) {
    for (const value of new Set(values)) counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  return counts;
}

/**
 * The attribute values most repeated in `sets`, one set per pause. Among equals
 * the one rarer in `everywhere` says more; one that holds for nearly every
 * point says nothing.
 */
function traits(sets: string[][], everywhere: MetricPoint[]): Trait[] {
  const usual = countPairs(everywhere.map(pairs));
  const rarity = (value: string) => usual.get(value) ?? 0;

  return [...countPairs(sets)]
    .flatMap(([value, pauses]) =>
      pauses >= MIN_PAUSES && rarity(value) < everywhere.length * UNIVERSAL
        ? { value, pauses }
        : [],
    )
    .sort((a, b) => b.pauses - a.pauses || rarity(a.value) - rarity(b.value))
    .slice(0, MAX_TRAITS);
}

export function groupPauses(
  pauses: MetricPoint[],
  { active, names }: Occurrences,
  renders: MetricPoint[],
): PauseGroup[] {
  const drawnDuring = ({ timeMs, value }: MetricPoint) =>
    renders.filter((r) => r.timeMs >= timeMs - value && r.timeMs - r.value <= timeMs);

  const describe = (group: MetricPoint[]): Pick<PauseGroup, 'traits' | 'rendering'> => ({
    traits: traits(group.map(pairs), pauses),
    rendering: traits(
      group.map((pause) => drawnDuring(pause).flatMap(pairs)),
      renders,
    ),
  });

  const actions = names.filter(({ name }) => !isPauseMetric(name) && !isRenderMetric(name));
  const groups: PauseGroup[] = [];
  let rest = pauses;

  while (groups.length < MAX_ACTIONS && rest.length >= MIN_PAUSES) {
    const [best] = actions
      .flatMap((name) => candidate(name, active, rest) ?? [])
      .sort((a, b) => b.score - a.score);

    if (!best) break;

    groups.push({ pauses: best.near, action: best.action, ...describe(best.near) });

    const taken = new Set(best.near);

    rest = rest.filter((pause) => !taken.has(pause));
  }

  if (rest.length >= MIN_PAUSES) groups.push({ pauses: rest, ...describe(rest) });

  return groups;
}
