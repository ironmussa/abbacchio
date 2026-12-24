import type { Context } from 'hono';

import { detectChanges } from '../lib/changes.js';
import { getStore } from '../storage/index.js';

const MAX_WINDOW_MINUTES = 7 * 24 * 60;
const MAX_BASELINE_DAYS = 365;
const MAX_FINDINGS = 100;

function positive(c: Context, field: string, fallback: number, max: number): number {
  const raw = c.req.query(field);

  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);

  if (!Number.isFinite(value) || value <= 0) throw new Error(`"${field}" must be a number above 0`);

  return Math.min(value, max);
}

/**
 * GET /api/changes - What is new or worse in the recent telemetry.
 *
 * Query params:
 *   - windowMinutes: the recent period to judge (default 60, at most a week)
 *   - baselineDays: how much history before it to compare with (default 7)
 *   - channel: only this channel (optional)
 *   - limit: findings returned at most (default 20)
 */
export async function getChanges(c: Context) {
  try {
    const report = await detectChanges(getStore(), {
      now: Date.now(),
      windowMinutes: positive(c, 'windowMinutes', 60, MAX_WINDOW_MINUTES),
      baselineDays: positive(c, 'baselineDays', 7, MAX_BASELINE_DAYS),
      channel: c.req.query('channel') || undefined,
      limit: Math.ceil(positive(c, 'limit', 20, MAX_FINDINGS)),
    });

    return c.json(report);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Invalid request' }, 400);
  }
}
