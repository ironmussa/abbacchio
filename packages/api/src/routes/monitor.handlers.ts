import type { Context } from 'hono';

import { DEFAULT_MONITOR_CHANNEL } from '../monitor/chrome-monitor.js';
import {
  DEFAULT_THRESHOLDS,
  evaluateMonitor,
  monitorCoverage,
  type MonitorThresholds,
} from '../monitor/monitor-rules.js';
import { getStore } from '../storage/index.js';

const MIB = 1024 ** 2;
const MAX_WINDOW_MINUTES = 24 * 60;

function positive(raw: string | undefined, field: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;

  const n = Number(raw);

  if (!Number.isFinite(n) || n <= 0) throw new Error(`"${field}" must be a number above 0`);

  return n;
}

function megabytes(raw: string | undefined, field: string, fallback: number): number {
  const mb = positive(raw, field);

  return mb === undefined ? fallback : mb * MIB;
}

/**
 * GET /api/monitor/findings - What the browser monitor's samples say is wrong.
 *
 * Query params:
 *   - channel: the monitor's channel (default "chrome-monitor")
 *   - windowMinutes: how far back to read (default 30, at most 1440)
 *   - highMb / spikeMb / risingMb: memory thresholds in megabytes
 *   - risingPct: growth of a process's low point that counts, in percent
 *   - busyRatio: main-thread share (0-1) above which a tab is reported
 *   - blockMs: milliseconds without a pause above which a tab's main thread is reported
 *   - minSamples: readings a series needs before a trend is claimed
 *
 * `samples: 0` means no monitor wrote to the channel in the window: there is
 * nothing to judge, which is not the same as nothing being wrong. `coverage`
 * says the same per source: without `tabs` no main-thread rule had anything to
 * read, and without `profiles` no block could be found.
 */
export async function getMonitorFindings(c: Context) {
  try {
    const channel = c.req.query('channel') || DEFAULT_MONITOR_CHANNEL;

    const windowMinutes = Math.min(
      positive(c.req.query('windowMinutes'), 'windowMinutes') ?? 30,
      MAX_WINDOW_MINUTES,
    );

    const thresholds: MonitorThresholds = {
      highBytes: megabytes(c.req.query('highMb'), 'highMb', DEFAULT_THRESHOLDS.highBytes),
      spikeBytes: megabytes(c.req.query('spikeMb'), 'spikeMb', DEFAULT_THRESHOLDS.spikeBytes),
      risingBytes: megabytes(c.req.query('risingMb'), 'risingMb', DEFAULT_THRESHOLDS.risingBytes),
      risingPct: positive(c.req.query('risingPct'), 'risingPct') ?? DEFAULT_THRESHOLDS.risingPct,
      busyRatio: positive(c.req.query('busyRatio'), 'busyRatio') ?? DEFAULT_THRESHOLDS.busyRatio,
      blockMs: positive(c.req.query('blockMs'), 'blockMs') ?? DEFAULT_THRESHOLDS.blockMs,
      minSamples:
        positive(c.req.query('minSamples'), 'minSamples') ?? DEFAULT_THRESHOLDS.minSamples,
    };

    const since = Date.now() - windowMinutes * 60_000;
    const { samples, truncated } = await getStore().metricPointsSince(channel, 'chrome.', since);

    return c.json({
      channel,
      windowMinutes,
      samples: samples.length,
      truncated,
      lastSampleAt: samples.at(-1)?.timeMs ?? null,
      coverage: monitorCoverage(samples),
      findings: evaluateMonitor(samples, thresholds),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Invalid request' }, 400);
  }
}
