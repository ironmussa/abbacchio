/** Any value that survives a JSON round trip: the shape of log `data` payloads from the API */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

export interface JsonObject {
  [key: string]: JsonValue;
}

export type LogLevelLabel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface LogEntry {
  id: string;
  level: number;
  levelLabel: LogLevelLabel;
  time: number;
  msg: string;
  namespace?: string;
  /** Channel/app identifier for multi-app support */
  channel: string;
  data: JsonObject;
  /** Self-declared emitter label (e.g. hostname or service name) */
  source?: string;
  /** Self-declared unique id of the emitting process/instance */
  instanceId?: string;
  /** True only if the source identity was cryptographically verified */
  sourceVerified?: boolean;
  /** If true, the log is encrypted and needs client-side decryption */
  encrypted?: boolean;
  /** The encrypted payload (only present if encrypted=true) */
  encryptedData?: string;
  /** Set to true after decryption fails */
  decryptionFailed?: boolean;
  /** True if the message was originally sent encrypted (persists after decryption) */
  wasEncrypted?: boolean;
}

export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** Start time in Unix Epoch milliseconds (converted from nanos at ingestion) */
  startTimeMs: number;
  /** End time in Unix Epoch milliseconds (converted from nanos at ingestion) */
  endTimeMs: number;
  channel: string;
  attributes: Record<string, string | number | boolean>;
  status?: {
    code: number;
    message?: string;
  };
}

export type MetricType = 'Sum' | 'Gauge' | 'Histogram';

export interface MetricDataPoint {
  name: string;
  description?: string;
  unit?: string;
  type: MetricType;
  channel: string;
  timeUnixNano: number;
  value: number;
  count?: number;
  bucketCounts?: number[];
  explicitBounds?: number[];
  attributes: Record<string, string | number | boolean>;
}

/** Array of selected log levels for multi-select filtering */
export type FilterLevels = LogLevelLabel[];

/** Array of selected namespaces for multi-select filtering */
export type FilterNamespaces = string[];

/** Time range options for filtering logs */
export const TIME_RANGE_OPTIONS = {
  '5m': 5 * 60 * 1000,
  '10m': 10 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '12h': 12 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
  '3d': 3 * 24 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
  '2w': 14 * 24 * 60 * 60 * 1000,
  'all': 0,
} as const;

export type TimeRange = keyof typeof TIME_RANGE_OPTIONS;
