import { LOG_LEVELS, type JsonObject, type LogLevelLabel } from '../types/index.js';

// Type guards for decoding parsed JSON and CLI input.

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const LEVEL_LABELS: ReadonlySet<string> = new Set(Object.values(LOG_LEVELS));

export function isLogLevelLabel(value: unknown): value is LogLevelLabel {
  return isString(value) && LEVEL_LABELS.has(value);
}
