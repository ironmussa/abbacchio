/**
 * Type guards for values decoded from JSON (request bodies, stored rows).
 */
import type { JsonObject, JsonValue, LogLevelNumber } from '../types.js';
import { LOG_LEVELS } from '../types.js';

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

/**
 * True for a JSON object (not null, an array, or a primitive)
 */
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True for a Pino level number that has a label (10, 20, ... 60)
 */
export function isLogLevelNumber(level: number): level is LogLevelNumber {
  return level in LOG_LEVELS;
}
