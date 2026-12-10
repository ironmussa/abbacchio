import { describe, it, expect, afterEach } from 'bun:test';

import type { Server } from 'bun';

import { parseOtlpMetrics } from '../../src/lib/otlp-parser.js';
import {
  animationPoints,
  longFramePoints,
  pagePoints,
  processPoints,
  profilePoints,
  toOtlpMetrics,
} from '../../src/monitor/chrome-monitor.js';
import {
  listPageTargets,
  pageLabel,
  PageSession,
  parseAnimationReading,
  parseLongFramesReading,
} from '../../src/monitor/chrome-pages.js';
import {
  chromeProcessKind,
  parsePsProcesses,
  parseWindowsProcesses,
} from '../../src/monitor/chrome-processes.js';
import { summarizeCpuProfile } from '../../src/monitor/cpu-profile.js';

describe('chromeProcessKind', () => {
  it('reads the role Chromium gives each child process', () => {
    expect(chromeProcessKind('"C:\\chrome.exe" --type=renderer --lang=en')).toBe('renderer');
    expect(chromeProcessKind('chrome --type=gpu-process')).toBe('gpu');
    expect(chromeProcessKind('chrome --type=utility --utility-sub-type=network')).toBe('utility');
    expect(chromeProcessKind('chrome --type=crashpad-handler')).toBe('other');
  });

  it('takes a process without a role for the browser itself', () => {
    expect(chromeProcessKind('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"')).toBe(
      'browser',
    );
  });
});

describe('parseWindowsProcesses', () => {
  it('reads an array of processes', () => {
    const json = JSON.stringify([
      {
        ProcessId: 15184,
        CommandLine: 'chrome.exe --type=renderer',
        PrivatePageCount: 2_900_000_000,
        WorkingSetSize: 2_100_000_000,
      },
      {
        ProcessId: 400,
        CommandLine: 'chrome.exe',
        PrivatePageCount: 300_000_000,
        WorkingSetSize: 250_000_000,
      },
    ]);

    expect(parseWindowsProcesses(json)).toEqual([
      { pid: 15184, kind: 'renderer', privateBytes: 2_900_000_000, workingSetBytes: 2_100_000_000 },
      { pid: 400, kind: 'browser', privateBytes: 300_000_000, workingSetBytes: 250_000_000 },
    ]);
  });

  // ConvertTo-Json prints one process as an object, not as an array of one.
  it('reads a single process', () => {
    const json = JSON.stringify({
      ProcessId: 7,
      CommandLine: null,
      PrivatePageCount: 10,
      WorkingSetSize: 5,
    });

    expect(parseWindowsProcesses(json)).toEqual([
      { pid: 7, kind: 'browser', privateBytes: 10, workingSetBytes: 5 },
    ]);
  });

  it('reads no output as no processes', () => {
    expect(parseWindowsProcesses('  \r\n')).toEqual([]);
  });
});

describe('parsePsProcesses', () => {
  it("keeps the browser's processes and reads the resident set in bytes", () => {
    const output = [
      '  812  204800 /opt/google/chrome/chrome --type=renderer --field-trial-handle=3',
      '  700  102400 /opt/google/chrome/chrome',
      '  901    4096 /usr/bin/node /srv/app.js --name chrome-helper',
      'garbage',
    ].join('\n');

    expect(parsePsProcesses(output, 'chrome')).toEqual([
      { pid: 812, kind: 'renderer', privateBytes: 204800 * 1024, workingSetBytes: 204800 * 1024 },
      { pid: 700, kind: 'browser', privateBytes: 102400 * 1024, workingSetBytes: 102400 * 1024 },
    ]);
  });
});

describe('pageLabel', () => {
  it('drops the query and fragment, which may carry private values', () => {
    expect(pageLabel('https://localhost:5173/threads?token=abc#frag')).toBe(
      'https://localhost:5173/threads',
    );
  });

  it('names other schemes without their content', () => {
    expect(pageLabel('chrome://settings/passwords')).toBe('chrome://');
    expect(pageLabel('not a url')).toBe('unknown');
  });
});

describe('pagePoints', () => {
  const target = {
    id: 'T1',
    url: 'https://localhost:5173/grid?x=1',
    webSocketDebuggerUrl: 'ws://x',
  };

  it('stores only levels on the first reading of a tab', () => {
    const points = pagePoints(target, {
      atMs: 0,
      counters: { JSHeapUsedSize: 100, Nodes: 5, TaskDuration: 9 },
    });

    expect(points.map((p) => p.name)).toEqual([
      'chrome.page.js_heap_used_bytes',
      'chrome.page.dom_nodes',
    ]);
    expect(points[0]?.attributes).toEqual({ target: 'T1', page: 'https://localhost:5173/grid' });
  });

  it('turns growing counters into a rate per second', () => {
    const previous = { atMs: 0, counters: { Timestamp: 100, TaskDuration: 10, LayoutCount: 50 } };

    const reading = {
      atMs: 99_999,
      counters: { Timestamp: 130, TaskDuration: 19, LayoutCount: 110 },
    };

    const byName = new Map(pagePoints(target, reading, previous).map((p) => [p.name, p.value]));

    // 9 seconds of work in 30 seconds, by Chrome's clock rather than ours.
    expect(byName.get('chrome.page.main_thread_busy_ratio')).toBeCloseTo(0.3);
    expect(byName.get('chrome.page.layouts_per_second')).toBeCloseTo(2);
  });

  it('skips the rate of a counter that started over', () => {
    const previous = { atMs: 0, counters: { TaskDuration: 50, LayoutCount: 10 } };
    const reading = { atMs: 10_000, counters: { TaskDuration: 2, LayoutCount: 30 } };
    const names = pagePoints(target, reading, previous).map((p) => p.name);

    expect(names).toEqual(['chrome.page.layouts_per_second']);
  });
});

describe('toOtlpMetrics', () => {
  it('produces a request the OTLP ingestion reads back as the same points', () => {
    const points = processPoints([
      { pid: 15184, kind: 'renderer', privateBytes: 2_900_000_000, workingSetBytes: 1 },
    ]);

    const parsed = parseOtlpMetrics(
      toOtlpMetrics(points, 'chrome-monitor', 1_700_000_000_123),
      'default',
    );

    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      name: 'chrome.process.private_bytes',
      type: 'Gauge',
      channel: 'chrome-monitor',
      value: 2_900_000_000,
      timeUnixNano: 1_700_000_000_123_000_000,
    });
    expect(parsed[0]?.attributes).toMatchObject({ pid: 15184, kind: 'renderer' });
  });
});

describe('tabs over the DevTools Protocol', () => {
  let server: Server<undefined> | undefined;

  afterEach(() => {
    server?.stop(true);
    server = undefined;
  });

  /** A debugging port with one tab that answers the two methods the monitor calls. */
  function fakeBrowser(): { port: number; calls: string[] } {
    const calls: string[] = [];

    server = Bun.serve({
      port: 0,
      fetch(request, srv) {
        const { pathname } = new URL(request.url);

        if (pathname === '/json/list') {
          return Response.json([
            {
              id: 'T1',
              type: 'page',
              url: 'https://app.test/',
              webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/page/T1`,
            },
            {
              id: 'W1',
              type: 'service_worker',
              url: 'https://app.test/sw.js',
              webSocketDebuggerUrl: 'ws://x',
            },
            {
              id: 'D1',
              type: 'page',
              url: 'devtools://devtools/bundled/x.html',
              webSocketDebuggerUrl: 'ws://x',
            },
          ]);
        }

        return srv.upgrade(request) ? undefined : new Response('not found', { status: 404 });
      },
      websocket: {
        message(socket, raw) {
          const { id, method, params } = JSON.parse(String(raw));
          const expression = String(params?.expression ?? '');

          calls.push(method);
          let result = {};

          if (method === 'Performance.getMetrics') {
            result = {
              metrics: [
                { name: 'JSHeapUsedSize', value: 4096 },
                { name: 'TaskDuration', value: 1.5 },
              ],
            };
          }

          if (method === 'Runtime.evaluate' && expression.includes('PerformanceObserver')) {
            result = {
              result: {
                type: 'string',
                value: JSON.stringify({ longestMs: 640, count: 2, supported: true }),
              },
            };
          } else if (method === 'Runtime.evaluate' && expression.includes('getAnimations')) {
            const value = JSON.stringify({
              running: 15,
              outOfView: 12,
              names: [
                { name: 'spin', running: 13, outOfView: 12 },
                { name: 'transition: opacity', running: 2, outOfView: 0 },
              ],
            });

            result = { result: { type: 'string', value } };
          }

          if (method === 'Profiler.stop') {
            result = {
              profile: {
                nodes: [
                  { id: 1, callFrame: { functionName: '(root)' }, children: [2] },
                  {
                    id: 2,
                    callFrame: {
                      functionName: 'render',
                      url: 'https://app.test/src/App.tsx?v=1',
                      lineNumber: 9,
                    },
                  },
                ],
                samples: [1, 2],
                timeDeltas: [600_000, 640_000],
              },
            };
          }

          // An event first: the session must not take it for an answer.
          socket.send(JSON.stringify({ method: 'Performance.metrics', params: {} }));
          socket.send(JSON.stringify({ id, result }));
        },
      },
    });

    return { port: server.port ?? 0, calls };
  }

  it('lists only real tabs', async () => {
    const { port } = fakeBrowser();
    const targets = await listPageTargets(port);

    expect(targets.map((t) => t.id)).toEqual(['T1']);
  });

  it('enables the performance counters once, then reads them with the animation count', async () => {
    const { port, calls } = fakeBrowser();
    const [target] = await listPageTargets(port);
    const session = await PageSession.open(target!);

    try {
      expect(await session.readCounters(true)).toEqual({
        JSHeapUsedSize: 4096,
        TaskDuration: 1.5,
        Animations: 15,
        AnimationsOutOfView: 12,
      });
      expect(session.lastAnimations?.names[0]).toEqual({
        name: 'spin',
        running: 13,
        outOfView: 12,
      });
      expect(await session.readCounters(false)).toEqual({
        JSHeapUsedSize: 4096,
        TaskDuration: 1.5,
      });
      expect(calls).toEqual([
        'Performance.enable',
        'Performance.getMetrics',
        'Runtime.evaluate',
        'Performance.getMetrics',
      ]);
    } finally {
      session.close();
    }

    expect(session.closed).toBe(true);
    await expect(session.readCounters(false)).rejects.toThrow('session closed');
  });

  it('reads the frames that blocked the tab', async () => {
    const { port } = fakeBrowser();
    const [target] = await listPageTargets(port);
    const session = await PageSession.open(target!);

    try {
      expect(await session.readLongFrames()).toEqual({ longestMs: 640, count: 2 });
    } finally {
      session.close();
    }
  });

  // Starting the profiler freezes the tab, so it is left running and started
  // once; the page is then told to leave that freeze out of its long frames.
  it('starts the profiler once, and starts it over only when its profile is taken', async () => {
    const { port, calls } = fakeBrowser();
    const [target] = await listPageTargets(port);
    const session = await PageSession.open(target!);

    try {
      expect(session.profileAgeMs()).toBe(0);
      await session.startProfile();
      await session.startProfile();
      expect(session.profileAgeMs(Date.now() + 5_000)).toBeGreaterThanOrEqual(5_000);

      // The page's count of long frames is stopped around each freeze: the evaluations.
      const started = [
        'Profiler.enable',
        'Profiler.setSamplingInterval',
        'Runtime.evaluate',
        'Profiler.start',
        'Runtime.evaluate',
      ];

      expect(calls.slice(1)).toEqual(started);

      const profile = await session.takeProfile();

      expect(profile?.samples).toEqual([1, 2]);
      expect(calls.slice(1)).toEqual([...started, 'Runtime.evaluate', 'Profiler.stop', ...started]);
      expect(
        profilePoints(target!, summarizeCpuProfile(profile!)).map((p) => [
          p.name,
          p.value,
          p.attributes.role,
          p.attributes.function,
        ]),
      ).toEqual([
        ['chrome.profile.block_ms', 640, undefined, undefined],
        ['chrome.profile.block_function_ms', 640, 'work', 'render'],
        ['chrome.profile.block_function_ms', 640, 'caller', 'render'],
      ]);
    } finally {
      session.close();
    }
  });
});

describe('parseLongFramesReading', () => {
  it('reads what the page answered', () => {
    expect(parseLongFramesReading('{"longestMs":1565.4,"count":3,"supported":true}')).toEqual({
      longestMs: 1565.4,
      count: 3,
    });
  });

  // A browser without long animation frames has nothing to say: no reading, rather than "no long frame".
  it('reads a browser without such frames, and anything else, as no reading', () => {
    expect(parseLongFramesReading('{"longestMs":0,"count":0,"supported":false}')).toBeUndefined();
    expect(
      parseLongFramesReading('{"longestMs":"long","count":1,"supported":true}'),
    ).toBeUndefined();
    expect(parseLongFramesReading('null')).toBeUndefined();
    expect(parseLongFramesReading('not json')).toBeUndefined();
  });
});

describe('parseAnimationReading', () => {
  it('reads what the page answered', () => {
    const value = JSON.stringify({
      running: 3,
      outOfView: 2,
      names: [{ name: 'spin', running: 3, outOfView: 2 }],
    });

    expect(parseAnimationReading(value)).toEqual({
      running: 3,
      outOfView: 2,
      names: [{ name: 'spin', running: 3, outOfView: 2 }],
    });
  });

  // The page is not trusted: it may have replaced what the expression calls.
  it('refuses an answer that is not a reading, and drops entries that are not names', () => {
    expect(parseAnimationReading('15')).toBeUndefined();
    expect(parseAnimationReading('null')).toBeUndefined();
    expect(parseAnimationReading('not json')).toBeUndefined();
    expect(parseAnimationReading('{"running":"many"}')).toBeUndefined();
    expect(
      parseAnimationReading(
        '{"running":2,"names":[{"name":5,"running":1},null,{"name":"x","running":2}]}',
      ),
    ).toEqual({ running: 2, outOfView: 0, names: [{ name: 'x', running: 2, outOfView: 0 }] });
  });
});

describe('animationPoints', () => {
  const target = {
    id: 'T1',
    url: 'https://localhost:5173/grid?x=1',
    webSocketDebuggerUrl: 'ws://x',
  };

  it('stores each name in view and out of view, without the empty sides', () => {
    const points = animationPoints(target, {
      running: 15,
      outOfView: 12,
      names: [
        { name: 'spin', running: 13, outOfView: 12 },
        { name: 'blink', running: 2, outOfView: 0 },
      ],
    });

    expect(points.map((p) => [p.attributes.animation, p.attributes.where, p.value])).toEqual([
      ['spin', 'in-view', 1],
      ['spin', 'out-of-view', 12],
      ['blink', 'in-view', 2],
    ]);
    expect(points[0]?.attributes.page).toBe('https://localhost:5173/grid');
  });
});

describe('profilePoints', () => {
  const target = { id: 'T1', url: 'https://localhost:5173/grid', webSocketDebuggerUrl: 'ws://x' };

  it('stores the frames of a cycle, a quiet one included', () => {
    expect(
      longFramePoints(target, { longestMs: 0, count: 0 }).map((p) => [p.name, p.value]),
    ).toEqual([
      ['chrome.page.longest_frame_ms', 0],
      ['chrome.page.long_frames', 0],
    ]);
  });

  it('stores nothing of a profile in which the thread never worked', () => {
    expect(profilePoints(target, { windowMs: 0, idleMs: 0, scriptMs: 0, nativeMs: 0 })).toEqual([]);
  });
});
