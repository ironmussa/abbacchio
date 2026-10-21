import type { JsonObject, JsonValue, TimeRange } from '../types';
import { TIME_RANGE_OPTIONS } from '../types';

export function isString(value: JsonValue): value is string {
  return typeof value === 'string';
}

export function isNumber(value: JsonValue): value is number {
  return typeof value === 'number';
}

/** Arrays and objects: the JSON values that nest other values */
export function isJsonContainer(value: JsonValue): value is JsonValue[] | JsonObject {
  return typeof value === 'object' && value !== null;
}

export function isTimeRange(value: string): value is TimeRange {
  return Object.prototype.hasOwnProperty.call(TIME_RANGE_OPTIONS, value);
}
