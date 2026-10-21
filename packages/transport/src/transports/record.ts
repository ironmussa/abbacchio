import { isNumber, isString } from "@abbacchio/otlp-core";

/** A logger timestamp: a Date, an ISO string or epoch milliseconds. */
export function isTimestamp(value: unknown): value is Date | string | number {
  return value instanceof Date || isString(value) || isNumber(value);
}

/** Stream callbacks take an Error; anything else thrown is wrapped in one. */
export function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
