import { describe, it, expect } from 'bun:test';
import { DEFAULT_THRESHOLDS, evaluateMonitor, type MonitorSample } from '../../src/monitor/monitor-rules.js';

const MIB = 1024 ** 2;

/** One process's memory, one reading every 30 seconds. */
function processSeries(megabytes: number[], kind = 'renderer', pid = 15184): MonitorSample[] {
  return megabytes.map((mb, i) => ({
    name: 'chrome.process.private_bytes',
    timeMs: i * 30_000,
    value: mb * MIB,
    attributes: { pid, kind },
  }));
}

function pageSeries(name: string, values: number[], target = 'T1'): MonitorSample[] {
  return values.map((value, i) => ({
    name,
    timeMs: i * 30_000,
    value,
    attributes: { target, page: 'https://localhost:5173/grid' },
  }));
}

const rules = (samples: MonitorSample[]) => evaluateMonitor(samples).map((finding) => finding.rule);

describe('evaluateMonitor', () => {
  it('finds nothing in a steady process', () => {
    expect(evaluateMonitor(processSeries([1400, 1450, 1420, 1460, 1410, 1440, 1430, 1450]))).toEqual([]);
  });

  it('reports a process above the limit', () => {
    const [finding] = evaluateMonitor(processSeries([2900, 2950]));

    expect(finding?.rule).toBe('memory-high');
    expect(finding?.subject).toBe('renderer pid 15184');
    expect(finding?.evidence.bytes).toBe(2950 * MIB);
  });

  // The renderer of the funny grid: 1.7 GB, a jump to 2.7 GB, back to 1.6 GB.
  it('reports a spike that came and went, though the last reading is normal', () => {
    const findings = evaluateMonitor(processSeries([1680, 1718, 2202, 2722, 2674, 2720, 1558, 1574, 1579]));

    expect(findings.map((finding) => finding.rule)).toEqual(['memory-spike']);
    expect(findings[0]?.message).toContain('1,558 MB and 2,722 MB');
  });

  it('reports a low point that keeps climbing', () => {
    // Sawtooth: garbage is collected each time, but less comes back every round.
    const series = processSeries([500, 700, 520, 720, 640, 840, 660, 860, 800, 1000, 820, 1020]);

    expect(rules(series)).toEqual(['memory-floor-rising']);
  });

  it('does not take a sawtooth over a flat low point for growth', () => {
    expect(rules(processSeries([500, 900, 510, 890, 505, 910, 500, 900, 515, 905, 500, 900]))).toEqual([]);
  });

  it('claims no trend from too few readings', () => {
    expect(rules(processSeries([500, 600, 700, 800, 900]))).toEqual([]);
  });

  it('judges only the renderer and GPU processes', () => {
    expect(rules(processSeries([2900, 2950], 'browser'))).toEqual([]);
    expect(rules(processSeries([2900, 2950], 'gpu'))).toEqual(['memory-high']);
  });

  it('judges each process by its own readings', () => {
    const samples = [...processSeries([100, 110], 'renderer', 1), ...processSeries([2500, 2600], 'renderer', 2)];
    const findings = evaluateMonitor(samples);

    expect(findings).toHaveLength(1);
    expect(findings[0]?.subject).toBe('renderer pid 2');
  });

  // Two spinners turning on an idle page held a third of the main thread.
  it('reports a tab whose main thread stays busy, with its running animations', () => {
    const samples = [
      ...pageSeries('chrome.page.main_thread_busy_ratio', [0.34, 0.36, 0.35, 0.33, 0.37, 0.35]),
      ...pageSeries('chrome.page.running_animations', [15, 15, 15, 15, 15, 15]),
    ];

    const [finding] = evaluateMonitor(samples);

    expect(finding?.rule).toBe('main-thread-busy');
    expect(finding?.subject).toBe('https://localhost:5173/grid');
    expect(finding?.evidence.runningAnimations).toBe(15);
    expect(finding?.message).toContain('35% busy');
  });

  it('does not report one burst of work in a quiet tab', () => {
    expect(rules(pageSeries('chrome.page.main_thread_busy_ratio', [0.02, 0.01, 0.95, 0.02, 0.03, 0.01]))).toEqual([]);
  });

  it('takes its limits from the caller', () => {
    const series = processSeries([900, 950]);

    expect(rules(series)).toEqual([]);
    expect(evaluateMonitor(series, { ...DEFAULT_THRESHOLDS, highBytes: 800 * MIB }).map((f) => f.rule)).toEqual(['memory-high']);
  });
});
