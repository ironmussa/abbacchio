/**
 * Logger class for Abbacchio (OTLP native)
 * Provides a structured logging API similar to Pino
 */

import {
  isNumber,
  isString,
  newSpanId,
  newTraceId,
  toTraceparent,
  type Attributes,
  type TraceContext,
} from '@abbacchio/otlp-core';

import { getChromeMemory } from './chrome-memory.js';
import {
  AbbacchioClient,
  type AbbacchioClientOptions,
  type LogEntry,
  type MetricRecord,
} from './client.js';
import { isObject } from './guards.js';
import { startNetworkCapture, stopNetworkCapture, type NetworkCaptureOptions } from './network.js';
import {
  startWebVitalsCapture,
  stopWebVitalsCapture,
  type WebVitalsCaptureOptions,
} from './web-vitals.js';

export interface LoggerOptions extends AbbacchioClientOptions, NetworkCaptureOptions {
  /** Logger name (used as namespace attribute). Defaults to 'app' */
  name?: string;
  /** Minimum log level. Defaults to 'debug' (20) */
  level?: number | 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  /** Include the current URL in log data. Defaults to false */
  includeUrl?: boolean;
  /** Capture Web Vitals (LCP, INP, CLS, FCP, TTFB). Defaults to false */
  captureWebVitals?: boolean;
  /** Web Vitals capture options */
  webVitalsOptions?: Omit<WebVitalsCaptureOptions, 'appName' | 'includeUrl'>;
}

interface NodeProcessGlobal {
  process?: { memoryUsage?: () => { heapUsed: number } };
}

export function getMemoryUsageBytes(): number {
  // SAFETY: every member is optional and probed before use, so this only reads
  // Node's `process` when the code runs there (tests, SSR); browsers have none.
  const nodeProcess = (globalThis as NodeProcessGlobal).process;

  if (nodeProcess?.memoryUsage) {
    return nodeProcess.memoryUsage().heapUsed;
  }

  const memory = getChromeMemory();

  if (memory) {
    return memory.usedJSHeapSize;
  }

  return 0;
}

export const LOG_LEVELS = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
} as const;

type LogLevel = keyof typeof LOG_LEVELS;

/** A started span; call `end` once the operation finishes. */
export interface LoggerSpan extends TraceContext {
  /** Header value for requests made inside the span, so the server continues its trace. */
  traceparent: string;
  end: (status?: 'OK' | 'ERROR', finalAttrs?: Record<string, string>) => void;
}

/**
 * Collaborators reached through this object so tests can substitute them.
 * Internal: not re-exported from the package entry point.
 */
export const loggerDependencies = {
  createClient: (options: AbbacchioClientOptions): AbbacchioClient => new AbbacchioClient(options),
  startNetworkCapture,
  stopNetworkCapture,
};

/**
 * Browser logger for Abbacchio (OTLP native)
 */
export class Logger {
  private client: AbbacchioClient;
  private loggerName: string;
  private minLevel: number;
  private includeUrl: boolean;
  private bindings: Attributes = {};

  constructor(options: LoggerOptions = {}) {
    this.client = loggerDependencies.createClient(options);
    this.loggerName = options.name || 'app';
    this.minLevel = this.parseLevel(options.level || 'debug');
    this.includeUrl = options.includeUrl ?? false;

    if (options.captureFetch || options.captureXhr || options.captureWebSockets) {
      this.enableNetworkCapture(options);
    }

    if (options.captureWebVitals) {
      this.enableWebVitals(options.webVitalsOptions);
    }
  }

  /** Dynamically enable network capture with options */
  enableNetworkCapture(options: NetworkCaptureOptions): void {
    const opts = { ...options };
    // Always ignore our own endpoint, even alongside user patterns, to avoid self-capture.
    opts.ignoreNetworkUrls = [...(opts.ignoreNetworkUrls ?? []), this.client.getEndpoint()];
    opts.name = opts.name || this.loggerName;
    loggerDependencies.startNetworkCapture(opts, (entry) => {
      this.client.add(entry);
    });
  }

  /** Dynamically disable network capture */
  disableNetworkCapture(): void {
    loggerDependencies.stopNetworkCapture();
  }

  /** Dynamically enable Web Vitals capture (LCP, INP, CLS, FCP, TTFB) */
  enableWebVitals(options?: Omit<WebVitalsCaptureOptions, 'appName' | 'includeUrl'>): void {
    startWebVitalsCapture(
      { ...options, appName: this.loggerName, includeUrl: this.includeUrl },
      (entry) => this.client.add(entry),
      (metric) => this.client.addMetric(metric),
    );
  }

  /** Dynamically disable Web Vitals capture */
  disableWebVitals(): void {
    stopWebVitalsCapture();
  }

  private parseLevel(level: number | LogLevel): number {
    if (isNumber(level)) return level;

    return LOG_LEVELS[level] ?? LOG_LEVELS.info;
  }

  private createEntry(level: number, msg: string, data?: Attributes): LogEntry {
    const entry: LogEntry = {
      level,
      time: Date.now(),
      name: this.loggerName,
      msg,
      ...this.bindings,
      ...data,
    };

    if (this.includeUrl && typeof window !== 'undefined') {
      entry.url = window.location.href;
    }

    return entry;
  }

  private log(
    level: number,
    msgOrData: string | Attributes,
    dataOrMsg?: string | Attributes,
  ): void {
    if (level < this.minLevel) return;

    let msg: string;
    let data: Attributes | undefined;

    if (isString(msgOrData)) {
      msg = msgOrData;
      data = isObject(dataOrMsg) ? dataOrMsg : undefined;
    } else {
      data = msgOrData;
      msg = isString(dataOrMsg) ? dataOrMsg : '';
    }

    const entry = this.createEntry(level, msg, data);
    this.client.add(entry);
  }

  trace(msg: string, data?: Attributes): void;
  trace(data: Attributes, msg?: string): void;
  trace(msgOrData: string | Attributes, dataOrMsg?: string | Attributes): void {
    this.log(LOG_LEVELS.trace, msgOrData, dataOrMsg);
  }

  debug(msg: string, data?: Attributes): void;
  debug(data: Attributes, msg?: string): void;
  debug(msgOrData: string | Attributes, dataOrMsg?: string | Attributes): void {
    this.log(LOG_LEVELS.debug, msgOrData, dataOrMsg);
  }

  info(msg: string, data?: Attributes): void;
  info(data: Attributes, msg?: string): void;
  info(msgOrData: string | Attributes, dataOrMsg?: string | Attributes): void {
    this.log(LOG_LEVELS.info, msgOrData, dataOrMsg);
  }

  warn(msg: string, data?: Attributes): void;
  warn(data: Attributes, msg?: string): void;
  warn(msgOrData: string | Attributes, dataOrMsg?: string | Attributes): void {
    this.log(LOG_LEVELS.warn, msgOrData, dataOrMsg);
  }

  error(msg: string, data?: Attributes): void;
  error(data: Attributes, msg?: string): void;
  error(msgOrData: string | Attributes, dataOrMsg?: string | Attributes): void {
    this.log(LOG_LEVELS.error, msgOrData, dataOrMsg);
  }

  fatal(msg: string, data?: Attributes): void;
  fatal(data: Attributes, msg?: string): void;
  fatal(msgOrData: string | Attributes, dataOrMsg?: string | Attributes): void {
    this.log(LOG_LEVELS.fatal, msgOrData, dataOrMsg);
  }

  metric(record: MetricRecord): void {
    this.client.addMetric(record);
  }

  /**
   * Starts a span. The browser cannot tell which operation a later log belongs
   * to: pass the span's ids with it, `logger.error(msg, { traceId, spanId })`.
   */
  startSpan(name: string, attrs?: Record<string, string>, parent?: TraceContext): LoggerSpan {
    const traceId = parent?.traceId ?? newTraceId();
    const spanId = newSpanId();
    const startNano = BigInt(Date.now()) * 1_000_000n;

    return {
      traceId,
      spanId,
      traceparent: toTraceparent({ traceId, spanId }),
      end: (status: 'OK' | 'ERROR' = 'OK', finalAttrs?: Record<string, string>) => {
        const endNano = BigInt(Date.now()) * 1_000_000n;
        this.client.addSpan({
          traceId,
          spanId,
          parentSpanId: parent?.spanId,
          name,
          kind: 1,
          startTimeUnixNano: startNano.toString(),
          endTimeUnixNano: endNano.toString(),
          attributes: { ...attrs, ...finalAttrs, 'logger.name': this.loggerName },
          status: { code: status === 'OK' ? 1 : 2 },
        });
      },
    };
  }

  async traceWithMemory<T>(
    name: string,
    operation: () => Promise<T> | T,
    attrs?: Record<string, string>,
  ): Promise<T> {
    const startMemory = getMemoryUsageBytes();
    const span = this.startSpan(name, attrs);
    let hasError = false;

    try {
      return await operation();
    } catch (error) {
      hasError = true;
      throw error;
    } finally {
      const endMemory = getMemoryUsageBytes();
      const memoryDelta = endMemory - startMemory;

      const finalAttrs = {
        'memory.start_bytes': String(startMemory),
        'memory.end_bytes': String(endMemory),
        'memory.delta_bytes': String(memoryDelta),
        'memory.is_leak_suspect': String(memoryDelta > 50_000_000), // > 50MB
      };

      span.end(hasError ? 'ERROR' : 'OK', finalAttrs);
    }
  }

  child(bindings: Attributes): Logger {
    // SAFETY: the object's prototype is this Logger, so it inherits every
    // method and field; only `bindings` is shadowed on the child below.
    const child = Object.create(this) as Logger;
    child.bindings = { ...this.bindings, ...bindings };

    return child;
  }

  async flush(): Promise<void> {
    await this.client.flush();
  }

  async close(): Promise<void> {
    loggerDependencies.stopNetworkCapture();
    stopWebVitalsCapture();
    await this.client.close();
  }

  setLevel(level: number | LogLevel): void {
    this.minLevel = this.parseLevel(level);
  }
}

export function createLogger(options?: LoggerOptions): Logger {
  return new Logger(options);
}
