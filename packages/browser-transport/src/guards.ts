// Type guards for decoding arbitrary values captured from the page (console
// arguments, promise rejection reasons, profiler values). String, number and
// boolean guards come from @abbacchio/otlp-core.

import { isBoolean, isNumber, isString, type Attributes } from '@abbacchio/otlp-core';

/** A string, number or boolean: the values that read the same as text. */
export function isScalar(value: unknown): value is string | number | boolean {
  return isString(value) || isNumber(value) || isBoolean(value);
}

export function isFunction(value: unknown): value is Function {
  return typeof value === 'function';
}

export function isBigInt(value: unknown): value is bigint {
  return typeof value === 'bigint';
}

export function isSymbol(value: unknown): value is symbol {
  return typeof value === 'symbol';
}

/** Any non-null object, arrays included. */
export function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** A non-null, non-array object, readable as a string-keyed record. */
export function isRecord(value: unknown): value is Attributes {
  return isObject(value) && !Array.isArray(value);
}

/** A string-keyed record or an array: anything with walkable children. */
export function isContainer(value: unknown): value is Attributes | unknown[] {
  return isObject(value);
}
