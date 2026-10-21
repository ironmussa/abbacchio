/**
 * Input Validation Middleware
 * Validates payload size, batch size, and individual log size
 */
import type { Context, Next, MiddlewareHandler } from 'hono';
import { isJsonObject } from '../lib/guards.js';
import type { JsonValue } from '../types.js';

export interface ValidatorConfig {
  maxPayloadSize: number;   // Maximum payload size in bytes (default: 1MB)
  maxBatchSize: number;     // Maximum number of logs in a batch (default: 1000)
  maxSingleLogSize: number; // Maximum size of a single log entry in bytes (default: 64KB)
}

const DEFAULT_CONFIG: ValidatorConfig = {
  maxPayloadSize: parseInt(process.env.MAX_PAYLOAD_SIZE || '1048576', 10),    // 1MB
  maxBatchSize: parseInt(process.env.MAX_BATCH_SIZE || '1000', 10),           // 1000 logs
  maxSingleLogSize: parseInt(process.env.MAX_SINGLE_LOG_SIZE || '65536', 10), // 64KB
};

/**
 * Validate incoming log payload
 */
export interface ValidationResult {
  valid: boolean;
  error?: string;
  statusCode?: 400 | 413;
}

/**
 * Validate a single log entry's shape and size
 */
export function validateLogEntry(log: JsonValue, maxSize: number): ValidationResult {
  if (!isJsonObject(log)) {
    return {
      valid: false,
      error: 'Log entry must be a JSON object',
      statusCode: 400,
    };
  }

  const serialized = JSON.stringify(log);

  if (serialized.length > maxSize) {
    return {
      valid: false,
      error: 'Log entry exceeds maximum allowed size',
      statusCode: 413,
    };
  }

  return { valid: true };
}

/**
 * Validate batch request
 */
export function validateBatch(
  logs: JsonValue,
  config: ValidatorConfig
): ValidationResult {
  if (!Array.isArray(logs)) {
    return {
      valid: false,
      error: 'logs must be an array',
      statusCode: 400,
    };
  }

  if (logs.length > config.maxBatchSize) {
    return {
      valid: false,
      error: 'Batch size exceeds maximum allowed',
      statusCode: 413,
    };
  }

  // Validate each log entry
  for (let i = 0; i < logs.length; i++) {
    const result = validateLogEntry(logs[i], config.maxSingleLogSize);

    if (!result.valid) {
      return {
        valid: false,
        error: `Log entry at index ${i}: ${result.error}`,
        statusCode: result.statusCode,
      };
    }
  }

  return { valid: true };
}

/**
 * Validate a parsed body: a `{ logs: [...] }` batch or a single log entry.
 * A failure without an explicit status is a 400 for a batch, 413 for a log.
 */
function validateBody(body: JsonValue, config: ValidatorConfig): ValidationResult {
  if (isJsonObject(body) && 'logs' in body) {
    const result = validateBatch(body.logs, config);

    return result.valid ? result : { ...result, statusCode: result.statusCode || 400 };
  }

  const result = validateLogEntry(body, config.maxSingleLogSize);

  return result.valid ? result : { ...result, statusCode: result.statusCode || 413 };
}

/**
 * Create validation middleware for log ingestion
 */
export function createValidatorMiddleware(
  config: Partial<ValidatorConfig> = {}
): MiddlewareHandler {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  return async (c: Context, next: Next) => {
    // Only validate POST requests to log endpoints
    if (c.req.method !== 'POST') {
      return next();
    }

    const payloadTooLarge = () => c.json({ error: 'Payload Too Large' }, 413);

    // Check Content-Length header if present
    const contentLength = c.req.header('content-length');

    if (contentLength && parseInt(contentLength, 10) > cfg.maxPayloadSize) {
      return payloadTooLarge();
    }

    // Clone request to read body for validation
    // Note: This adds overhead but is necessary for validation
    let body: JsonValue;

    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: 'Invalid JSON', message: 'Request body must be valid JSON' },
        400
      );
    }

    // Validate total body size
    const bodyStr = JSON.stringify(body);

    if (bodyStr.length > cfg.maxPayloadSize) {
      return payloadTooLarge();
    }

    const result = validateBody(body, cfg);

    if (!result.valid) {
      // validateBody always sets the status of an invalid result.
      const status = result.statusCode ?? 400;

      return c.json(
        { error: status === 413 ? 'Payload Too Large' : 'Bad Request', message: result.error },
        status
      );
    }

    // Store parsed body for handler to use (avoid re-parsing)
    c.set('validatedBody', body);

    await next();
  };
}

/**
 * Get validated body from context (set by validator middleware)
 */
export function getValidatedBody(c: Context): JsonValue | null {
  const body: JsonValue | undefined = c.get('validatedBody');

  return body ?? null;
}

/**
 * Get default config (for testing)
 */
export function getDefaultValidatorConfig(): ValidatorConfig {
  return { ...DEFAULT_CONFIG };
}
