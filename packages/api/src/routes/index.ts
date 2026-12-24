import { Hono } from 'hono';

import { getChanges } from './changes.handlers.js';
import { compareRunsHandler, getVersions } from './compare.handlers.js';
import {
  getLogs,
  ingestLogs,
  clearLogs,
  deleteChannel,
  getChannels,
  getStats,
  getMetrics,
  getTraces,
  executeSql,
  getLogCounts,
  streamLogs,
} from './logs.handlers.js';
import { getMonitorFindings } from './monitor.handlers.js';
import { ingestOtlpLogs, ingestOtlpMetrics, ingestOtlpTraces } from './otlp.handlers.js';

const router = new Hono();

// Standard API routes (under /api)
router.post('/api/logs', ingestLogs);

router.get('/api/logs/counts', getLogCounts);

router.get('/api/logs', getLogs);

router.delete('/api/logs', clearLogs);

router.get('/api/channels', getChannels);

router.delete('/api/channels', deleteChannel);

router.get('/api/metrics', getMetrics);

router.get('/api/traces', getTraces);

router.get('/api/stats', getStats);

router.post('/api/sql', executeSql);

router.get('/api/stream', streamLogs);

router.get('/api/compare', compareRunsHandler);

router.get('/api/changes', getChanges);

router.get('/api/versions', getVersions);

router.get('/api/monitor/findings', getMonitorFindings);

// OTLP Ingestion Routes (under /v1 per OpenTelemetry spec)
router.post('/v1/logs', ingestOtlpLogs);

router.post('/v1/metrics', ingestOtlpMetrics);

router.post('/v1/traces', ingestOtlpTraces);

export default router;
