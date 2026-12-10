import { describe, it, expect } from 'bun:test';

import {
  sourceLabel,
  summarizeCpuProfile,
  type CpuProfile,
  type ProfileNode,
} from '../../src/monitor/cpu-profile.js';

const APP = 'https://localhost:5173/src/lib/avatar-cache.ts?t=1796609769714';
const REACT = 'https://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=abc';

/**
 * (root) ─ (idle)
 *        ├ (program)
 *        └ load [app] ─ flushSync [react] ─ renderRow [app]
 */
const NODES: ProfileNode[] = [
  { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 3, 4] },
  { id: 2, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
  { id: 3, callFrame: { functionName: '(program)', url: '', lineNumber: -1 } },
  { id: 4, callFrame: { functionName: 'load', url: APP, lineNumber: 46 }, children: [5] },
  { id: 5, callFrame: { functionName: 'flushSync', url: REACT, lineNumber: 900 }, children: [6] },
  {
    id: 6,
    callFrame: {
      functionName: 'renderRow',
      url: 'https://localhost:5173/src/Row.tsx',
      lineNumber: 11,
    },
  },
];

/** A profile from `[node, milliseconds]` samples, after the sample every profile starts with. */
function profile(samples: Array<[node: number, ms: number]>): CpuProfile {
  return {
    nodes: NODES,
    samples: [3, ...samples.map(([node]) => node)],
    timeDeltas: [600_000, ...samples.map(([, ms]) => ms * 1000)],
  };
}

describe('sourceLabel', () => {
  it('keeps the path and drops the host, the query and the fragment', () => {
    expect(sourceLabel(APP)).toBe('/src/lib/avatar-cache.ts');
    expect(sourceLabel('https://app.test/assets/App-CUA1.js#x')).toBe('/assets/App-CUA1.js');
  });

  it('names what has no script', () => {
    expect(sourceLabel('')).toBe('(native)');
    expect(sourceLabel(undefined)).toBe('(native)');
    expect(sourceLabel('chrome-extension://abc/content.js')).toBe('chrome-extension://');
    expect(sourceLabel('not a url')).toBe('(unknown)');
  });
});

describe('summarizeCpuProfile', () => {
  it("splits the window between idle, JavaScript and the browser's own work", () => {
    const summary = summarizeCpuProfile(
      profile([
        [2, 700],
        [3, 200],
        [6, 100],
      ]),
    );

    expect(summary).toMatchObject({ windowMs: 1000, idleMs: 700, nativeMs: 200, scriptMs: 100 });
  });

  // A promise continuation in avatar-cache.ts that the browser billed 1.5 s to:
  // the time was React rendering under it, which only the stack shows.
  it("finds the longest stretch without a pause, the work in it and the page's functions above", () => {
    const summary = summarizeCpuProfile(
      profile([
        [6, 40],
        [2, 500],
        [6, 900],
        [5, 400],
        [3, 200],
        [2, 300],
        [4, 60],
      ]),
    );

    const block = summary.longestBlock!;

    expect(block.startMs).toBe(540);
    expect(block.durationMs).toBe(1500);
    expect(block.self.map((f) => [f.function, f.ms])).toEqual([
      ['renderRow', 900],
      ['flushSync', 400],
      ['(program)', 200],
    ]);
    expect(block.self[0]).toMatchObject({ source: '/src/Row.tsx', line: 12 });
    // `load` has all the JavaScript of the block under it; React's own function is not the page's.
    expect(block.callers.map((f) => [f.function, f.ms])).toEqual([
      ['load', 1300],
      ['renderRow', 900],
    ]);
    expect(block.callers[0]).toMatchObject({ source: '/src/lib/avatar-cache.ts', line: 47 });
  });

  it('counts a function once per sample, however deep it recurses', () => {
    const nodes: ProfileNode[] = [
      { id: 1, callFrame: { functionName: '(root)' }, children: [2] },
      {
        id: 2,
        callFrame: { functionName: 'walk', url: 'https://app.test/src/tree.ts', lineNumber: 4 },
        children: [3],
      },
      {
        id: 3,
        callFrame: { functionName: 'walk', url: 'https://app.test/src/tree.ts', lineNumber: 4 },
      },
    ];

    const summary = summarizeCpuProfile({ nodes, samples: [1, 3], timeDeltas: [0, 250_000] });

    expect(summary.longestBlock?.callers).toEqual([
      { function: 'walk', source: '/src/tree.ts', line: 5, ms: 250 },
    ]);
  });

  it('keeps only the top functions asked for', () => {
    const summary = summarizeCpuProfile(
      profile([
        [6, 30],
        [5, 20],
        [3, 10],
      ]),
      { top: 1 },
    );

    expect(summary.longestBlock?.self.map((f) => f.function)).toEqual(['renderRow']);
  });

  // Starting the profiler freezes the tab for as long as the first sample says.
  // A monitor that counted it would report its own freeze as the page's block.
  it('leaves out the first sample, which is the profiler starting', () => {
    const summary = summarizeCpuProfile({
      nodes: NODES,
      samples: [3, 2, 6],
      timeDeltas: [600_000, 100_000, 30_000],
    });

    expect(summary).toMatchObject({ windowMs: 130, nativeMs: 0, scriptMs: 30 });
    expect(summary.longestBlock?.durationMs).toBe(30);
  });

  it('reads a thread that never worked, and an empty profile, as no block', () => {
    expect(summarizeCpuProfile(profile([[2, 1000]])).longestBlock).toBeUndefined();
    expect(summarizeCpuProfile({})).toEqual({ windowMs: 0, idleMs: 0, scriptMs: 0, nativeMs: 0 });
  });
});
