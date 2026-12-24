import { describe, expect, it } from 'bun:test';

import { getStore } from '../../src/storage/index.js';
import { createTestApp } from '../helpers/test-app.js';

const HOUR = 3_600_000;

describe('GET /api/changes', () => {
  it('compares the last minutes with the history', async () => {
    const error = { level: 50, levelLabel: 'error', channel: 'app', data: {} } as const;

    getStore().insertLogs([
      { ...error, id: 'old', time: Date.now() - 5 * HOUR, msg: 'old' },
      { ...error, id: 'new', time: Date.now() - 1000, msg: 'boom' },
    ]);

    const response = await createTestApp().request('/api/changes?windowMinutes=30&channel=app');

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      findings: [{ kind: 'new-error', pattern: 'boom', channel: 'app' }],
      omitted: 0,
      notJudged: [],
    });
  });

  it.each(['windowMinutes=abc', 'baselineDays=0', 'limit=-1'])('rejects %s', async (query) => {
    const response = await createTestApp().request(`/api/changes?${query}`);

    expect(response.status).toBe(400);
  });
});
