import type { SpanProfile } from './store.js';

/** Spans a period needs before its median, or its p95, says how that period was. */
export const MIN_FOR_P50 = 20;
export const MIN_FOR_P95 = 100;

/** Share of the earlier periods that counts as usual. */
export const USUAL = 0.9;

interface SpanGroup {
  channel: string;
  name: string;
  errors: number;
  durations: number[];
  periods: Map<number, number[]>;
}

function percentile(values: number[], fraction: number): number {
  const sorted = Float64Array.from(values).sort();

  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

/** The value of `fraction` that 90% of the periods stay within, or null when none has enough spans. */
function usualHigh(group: SpanGroup, fraction: number, minimum: number): number | null {
  const perPeriod = [...group.periods.values()].flatMap((durations) =>
    durations.length >= minimum ? [percentile(durations, fraction)] : [],
  );

  return perPeriod.length > 0 ? percentile(perPeriod, USUAL) : null;
}

/** Collects spans one by one and summarizes them per channel and name. */
export class SpanProfiler {
  private readonly groups = new Map<string, SpanGroup>();

  constructor(private readonly periodMs: number) {}

  add(span: {
    channel: string;
    name: string;
    time: number;
    duration: number;
    failed: number;
  }): void {
    const key = `${span.channel}\u0000${span.name}`;
    let group = this.groups.get(key);

    if (!group) {
      const { channel, name } = span;

      group = { channel, name, errors: 0, durations: [], periods: new Map() };
      this.groups.set(key, group);
    }

    group.errors += span.failed;
    group.durations.push(span.duration);

    const period = Math.floor(span.time / this.periodMs);
    const durations = group.periods.get(period);

    if (durations) durations.push(span.duration);
    else group.periods.set(period, [span.duration]);
  }

  profiles(): SpanProfile[] {
    return [...this.groups.values()].map((group) => ({
      channel: group.channel,
      name: group.name,
      count: group.durations.length,
      errors: group.errors,
      p50: percentile(group.durations, 0.5),
      p95: percentile(group.durations, 0.95),
      usualHighP50: usualHigh(group, 0.5, MIN_FOR_P50),
      usualHighP95: usualHigh(group, 0.95, MIN_FOR_P95),
    }));
  }
}
