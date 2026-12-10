/**
 * Runs the browser monitor inside the server process, so a developer's
 * Abbacchio samples their browser without a second command.
 */

import { DEFAULT_MONITOR_CHANNEL, runChromeMonitor } from './chrome-monitor.js';

export interface EmbeddedMonitorSettings {
  intervalMs: number;
  processName: string;
  cdpPort?: number;
  channel: string;
  /** Keep each tab's CPU profiler on, to find what blocks its main thread. */
  profile: boolean;
}

type Environment = Record<string, string | undefined>;

function positiveInt(raw: string | undefined, max: number): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;

  const n = Number(raw);

  return n >= 1 && n <= max ? n : undefined;
}

/**
 * Whether the server samples the browser, and how.
 *
 * On by default in development, where the server runs on the developer's own
 * machine beside the browser they are debugging. Off in production, tests,
 * `sandbox` and `bench`, where the host's browser is nobody's subject;
 * `MONITOR_CHROME` forces either way.
 */
export function embeddedMonitorSettings(env: Environment): EmbeddedMonitorSettings | undefined {
  const flag = env.MONITOR_CHROME;

  const enabled =
    flag === undefined || flag === ''
      ? env.NODE_ENV === undefined || env.NODE_ENV === 'development'
      : flag === 'true';

  if (!enabled) return undefined;

  const processName = env.MONITOR_CHROME_PROCESS ?? 'chrome';

  return {
    intervalMs: (positiveInt(env.MONITOR_CHROME_INTERVAL, 86_400) ?? 30) * 1000,
    processName: /^[\w .-]+$/.test(processName) ? processName : 'chrome',
    cdpPort: positiveInt(env.MONITOR_CHROME_CDP_PORT, 65_535),
    channel: env.MONITOR_CHROME_CHANNEL || DEFAULT_MONITOR_CHANNEL,
    // Off unless asked for: a profiler that is always on slows every tab a little.
    profile: env.MONITOR_CHROME_PROFILE === 'true',
  };
}

// Kept on the global object: `bun --hot` evaluates the server module again on
// every edit, and each evaluation would otherwise leave one more monitor sampling.
const running = globalThis as typeof globalThis & { __abbacchioChromeMonitor?: AbortController };

/**
 * Starts the monitor against this server, replacing the one a previous
 * evaluation of the module started. Returns what stops it.
 */
export function startEmbeddedMonitor(
  settings: EmbeddedMonitorSettings,
  port: number,
  apiKey: string | undefined,
): AbortController {
  running.__abbacchioChromeMonitor?.abort();

  const controller = new AbortController();

  running.__abbacchioChromeMonitor = controller;

  let lastProblem = '';

  void runChromeMonitor({
    ...settings,
    url: `http://127.0.0.1:${port}`,
    apiKey,
    countAnimations: true,
    signal: controller.signal,
    report: (line) => {
      // The server's log is not the monitor's: say a problem once, and again only when it changes.
      const problem = /\s{2}\((.*)\)$/.exec(line)?.[1] ?? '';

      if (problem !== '' && problem !== lastProblem) console.warn(`[monitor] ${problem}`);

      lastProblem = problem;
    },
  }).catch((error) => {
    // The server treats an unhandled rejection as fatal; the monitor is not worth a restart.
    console.warn(`[monitor] stopped: ${error instanceof Error ? error.message : String(error)}`);
  });

  return controller;
}

export function stopEmbeddedMonitor(): void {
  running.__abbacchioChromeMonitor?.abort();
  running.__abbacchioChromeMonitor = undefined;
}
