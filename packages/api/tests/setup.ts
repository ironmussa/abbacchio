import { beforeEach } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { resetIdPool } from '../src/lib/id-pool.js';
import { resetLogBuffer } from '../src/lib/log-buffer.js';
import { resetMetricBuffer } from '../src/lib/metric-buffer.js';
import { resetTraceBuffer } from '../src/lib/trace-buffer.js';
import { resetRateLimiter } from '../src/middleware/rate-limiter.js';
import { resetStore } from '../src/storage/index.js';

// Use a temporary directory for test databases so tests never write to the
// production ./data/logs.db file. Each test run gets a fresh temp dir; each
// beforeEach creates a new DB file via the counter to avoid WAL lock issues.
process.env.ABBACCHIO_STORAGE = 'sqlite';

const testDir = mkdtempSync(join(tmpdir(), 'abbacchio-test-'));
let testDbCounter = 0;

// Reset all singletons between tests for isolation
beforeEach(async () => {
  testDbCounter++;
  process.env.SQLITE_PATH = join(testDir, `test-${testDbCounter}.db`);
  await resetStore();
  resetLogBuffer();
  resetIdPool();
  resetRateLimiter();
  resetMetricBuffer();
  resetTraceBuffer();
});
