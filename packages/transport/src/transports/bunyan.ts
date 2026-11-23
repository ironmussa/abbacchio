import { Writable } from 'stream';

import { isNumber, type Attributes } from '@abbacchio/otlp-core';

import { AbbacchioClient, type AbbacchioClientOptions, type LogRecord } from '../client.js';
import { isTimestamp, toError } from './record.js';

export interface BunyanStreamOptions extends AbbacchioClientOptions {
  /** Bunyan log level (optional) */
  level?: number | string;
}

/**
 * Bunyan stream for Abbacchio (OTLP native).
 *
 * @example
 * ```typescript
 * import bunyan from "bunyan";
 * import { bunyanStream } from "@abbacchio/transport/transports/bunyan";
 *
 * const logger = bunyan.createLogger({
 *   name: "myapp",
 *   streams: [
 *     { stream: process.stdout },
 *     bunyanStream({
 *       endpoint: "http://localhost:4000",
 *       serviceName: "my-app",
 *     }),
 *   ],
 * });
 *
 * logger.info("Hello from Bunyan!");
 * ```
 */
export class AbbacchioBunyanStream extends Writable {
  private client: AbbacchioClient;
  public level?: number | string;

  constructor(opts: BunyanStreamOptions = {}) {
    super({ objectMode: true });
    this.client = new AbbacchioClient(opts);
    this.level = opts.level;
  }

  _write(
    chunk: Attributes,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    try {
      const log = this.transformLog(chunk);
      this.client.add(log);
      callback();
    } catch (err) {
      callback(toError(err));
    }
  }

  private transformLog(record: Attributes): LogRecord {
    const { name, hostname, pid, level, msg, time, v: _v, ...rest } = record;

    return {
      level: isNumber(level) ? level : undefined,
      msg: msg === undefined ? undefined : String(msg),
      time: time && isTimestamp(time) ? new Date(time).getTime() : Date.now(),
      name,
      hostname,
      pid,
      ...rest,
    };
  }

  setServiceName(name: string): void {
    this.client.setServiceName(name);
  }
  getServiceName(): string {
    return this.client.getServiceName();
  }
  enable(): void {
    this.client.enable();
  }
  disable(): void {
    this.client.disable();
  }
  isEnabled(): boolean {
    return this.client.isEnabled();
  }

  _final(callback: (error?: Error | null) => void): void {
    this.client
      .close()
      .then(() => callback())
      .catch(callback);
  }
}

/** A bunyan stream entry: pass it in the logger's `streams` array. */
export interface BunyanStreamEntry {
  stream: AbbacchioBunyanStream;
  level?: number | string;
  type: 'raw';
}

export function bunyanStream(opts?: BunyanStreamOptions): BunyanStreamEntry {
  const stream = new AbbacchioBunyanStream(opts);

  return {
    stream,
    level: opts?.level,
    type: 'raw',
  };
}

export default bunyanStream;
