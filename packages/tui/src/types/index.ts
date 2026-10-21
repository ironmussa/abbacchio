/**
 * Pino log levels
 */
export const LOG_LEVELS = {
  10: 'trace',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal',
} as const;

export type LogLevelNumber = keyof typeof LOG_LEVELS;

export type LogLevelLabel = (typeof LOG_LEVELS)[LogLevelNumber];

/** A JSON value, as logs arrive from the API or after decryption. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

export interface JsonObject {
  [key: string]: JsonValue;
}

/**
 * Normalized log entry
 */
export interface LogEntry {
  id: string;
  level: number;
  levelLabel: LogLevelLabel;
  time: number;
  msg: string;
  namespace?: string;
  channel: string;
  data: JsonObject;
  encrypted?: boolean;
  encryptedData?: string;
}

/**
 * Connection status
 */
export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

/**
 * CLI options
 */
export interface CLIOptions {
  channel: string;
  apiUrl: string;
  key?: string;
  level?: LogLevelLabel;
}

/**
 * Filter state
 */
export interface FilterState {
  level: LogLevelNumber | null;
  search: string;
  namespace?: string;
}
