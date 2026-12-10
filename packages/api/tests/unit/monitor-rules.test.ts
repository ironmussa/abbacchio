import { describe, it, expect } from 'bun:test';

import {
  DEFAULT_THRESHOLDS,
  evaluateMonitor,
  monitorCoverage,
  type MonitorSample,
} from '../../src/monitor/monitor-rules.js';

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
    expect(
      evaluateMonitor(processSeries([1400, 1450, 1420, 1460, 1410, 1440, 1430, 1450])),
    ).toEqual([]);
  });

  it('reports a process above the limit', () => {
    const [finding] = evaluateMonitor(processSeries([2900, 2950]));

    expect(finding?.rule).toBe('memory-high');
    expect(finding?.subject).toBe('renderer pid 15184');
    expect(finding?.evidence.bytes).toBe(2950 * MIB);
  });

  // The renderer of the funny grid: 1.7 GB, a jump to 2.7 GB, back to 1.6 GB.
  it('reports a spike that came and went, though the last reading is normal', () => {
    const findings = evaluateMonitor(
      processSeries([1680, 1718, 2202, 2722, 2674, 2720, 1558, 1574, 1579]),
    );

    expect(findings.map((finding) => finding.rule)).toEqual(['memory-spike']);
    expect(findings[0]?.message).toContain('1,558 MB and 2,722 MB');
  });

  it('reports a low point that keeps climbing', () => {
    // Sawtooth: garbage is collected each time, but less comes back every round.
    const series = processSeries([500, 700, 520, 720, 640, 840, 660, 860, 800, 1000, 820, 1020]);

    expect(rules(series)).toEqual(['memory-floor-rising']);
  });

  it('does not take a sawtooth over a flat low point for growth', () => {
    expect(
      rules(processSeries([500, 900, 510, 890, 505, 910, 500, 900, 515, 905, 500, 900])),
    ).toEqual([]);
  });

  it('claims no trend from too few readings', () => {
    expect(rules(processSeries([500, 600, 700, 800, 900]))).toEqual([]);
  });

  it('judges only the renderer and GPU processes', () => {
    expect(rules(processSeries([2900, 2950], 'browser'))).toEqual([]);
    expect(rules(processSeries([2900, 2950], 'gpu'))).toEqual(['memory-high']);
  });

  it('judges each process by its own readings', () => {
    const samples = [
      ...processSeries([100, 110], 'renderer', 1),
      ...processSeries([2500, 2600], 'renderer', 2),
    ];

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

  // funny with agents running: two thirds of the main thread gone with nobody
  // touching the page, 3% of it JavaScript, most animations scrolled out of view.
  it('says when a busy tab is drawing frames rather than running code, and which animations ask for them', () => {
    const named = (animation: string, where: string, value: number): MonitorSample => ({
      name: 'chrome.page.animations_by_name',
      timeMs: 5 * 30_000,
      value,
      attributes: { target: 'T1', page: 'https://localhost:5173/grid', animation, where },
    });

    const [finding] = evaluateMonitor([
      ...pageSeries('chrome.page.main_thread_busy_ratio', [0.7, 0.66, 0.72, 0.68, 0.71, 0.69]),
      ...pageSeries('chrome.page.script_ratio', [0.03, 0.02, 0.03, 0.04, 0.03, 0.03]),
      ...pageSeries('chrome.page.running_animations', [24, 24, 24, 24, 24, 24]),
      ...pageSeries('chrome.page.animations_out_of_view', [15, 15, 15, 15, 15, 15]),
      named('d4c-frame', 'out-of-view', 12),
      named('status-glyph-blink', 'in-view', 5),
      { ...named('old-name', 'in-view', 9), timeMs: 30_000 },
    ]);

    expect(finding?.message).toContain('24 animations running, 15 of them out of view');
    expect(finding?.message).toContain('JavaScript is 3% of the time');
    expect(finding?.evidence).toMatchObject({ animationsOutOfView: 15, scriptRatio: 0.03 });
    // Only the names of the last reading: an animation that stopped is not blamed.
    expect(finding?.details).toEqual([
      '12 × d4c-frame out of view',
      '5 × status-glyph-blink in view',
    ]);
  });

  it('does not call a tab busy with its own code a tab drawing frames', () => {
    const [finding] = evaluateMonitor([
      ...pageSeries('chrome.page.main_thread_busy_ratio', [0.6, 0.6, 0.6, 0.6, 0.6, 0.6]),
      ...pageSeries('chrome.page.script_ratio', [0.5, 0.5, 0.5, 0.5, 0.5, 0.5]),
    ]);

    expect(finding?.message).toBe(
      'The main thread of https://localhost:5173/grid was 60% busy through the window.',
    );
    expect(finding?.details).toBeUndefined();
  });

  describe('a blocked main thread', () => {
    const fn = (
      role: string,
      name: string,
      source: string,
      line: number,
      value: number,
      timeMs: number,
    ): MonitorSample => ({
      name: 'chrome.profile.block_function_ms',
      timeMs,
      value,
      attributes: {
        target: 'T1',
        page: 'https://localhost:5173/grid',
        role,
        function: name,
        source,
        line,
      },
    });

    it('reports the longest frame with the functions the profile of that reading stored', () => {
      const [finding] = evaluateMonitor([
        ...pageSeries('chrome.page.longest_frame_ms', [12, 760, 20, 1565, 9]),
        fn('work', 'renderRow', '/src/Row.tsx', 12, 900, 3 * 30_000),
        fn('caller', 'load', '/src/lib/avatar-cache.ts', 47, 1300, 3 * 30_000),
        fn('work', 'other', '/src/other.ts', 1, 700, 30_000),
      ]);

      expect(finding?.rule).toBe('main-thread-blocked');
      expect(finding?.message).toContain('blocked its main thread for 1,565 ms');
      expect(finding?.message).toContain('2 readings of the window had a frame over 500 ms');
      expect(finding?.evidence).toMatchObject({
        blockMs: 1565,
        atMs: 3 * 30_000,
        readingsWithBlock: 2,
        readings: 5,
      });
      expect(finding?.details).toEqual([
        'work: renderRow (/src/Row.tsx:12) 900 ms',
        'under: load (/src/lib/avatar-cache.ts:47) 1,300 ms',
      ]);
    });

    // The first long frame of a tab comes before its profiler runs.
    it('describes the longest frame that has a profile when the longest one has none', () => {
      const [finding] = evaluateMonitor([
        ...pageSeries('chrome.page.longest_frame_ms', [8228, 0, 902, 0]),
        fn('work', 'abbacchioTrialBlock', '(native)', 1, 525, 2 * 30_000),
      ]);

      expect(finding?.message).toContain('blocked its main thread for 8,228 ms');
      expect(finding?.details).toEqual([
        'of the 902 ms frame read at 1970-01-01T00:01:00.000Z:',
        'work: abbacchioTrialBlock ((native):1) 525 ms',
      ]);
    });

    it('reports nothing under the limit, which the caller sets', () => {
      const series = pageSeries('chrome.page.longest_frame_ms', [120, 300, 80]);

      expect(rules(series)).toEqual([]);
      expect(
        evaluateMonitor(series, { ...DEFAULT_THRESHOLDS, blockMs: 250 }).map((f) => f.rule),
      ).toEqual(['main-thread-blocked']);
    });
  });

  describe('monitorCoverage', () => {
    it('says which sources the samples came from', () => {
      expect(monitorCoverage(processSeries([100, 110]))).toEqual({ tabs: false, profiles: false });
      expect(monitorCoverage(pageSeries('chrome.page.dom_nodes', [5]))).toEqual({
        tabs: true,
        profiles: false,
      });
      expect(
        monitorCoverage([
          ...pageSeries('chrome.page.dom_nodes', [5]),
          ...pageSeries('chrome.page.longest_frame_ms', [0]),
        ]),
      ).toEqual({ tabs: true, profiles: true });
    });
  });

  it('does not report one burst of work in a quiet tab', () => {
    expect(
      rules(pageSeries('chrome.page.main_thread_busy_ratio', [0.02, 0.01, 0.95, 0.02, 0.03, 0.01])),
    ).toEqual([]);
  });

  it('takes its limits from the caller', () => {
    const series = processSeries([900, 950]);

    expect(rules(series)).toEqual([]);
    expect(
      evaluateMonitor(series, { ...DEFAULT_THRESHOLDS, highBytes: 800 * MIB }).map((f) => f.rule),
    ).toEqual(['memory-high']);
  });
});
