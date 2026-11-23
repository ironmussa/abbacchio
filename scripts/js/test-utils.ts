/**
 * Shared utilities for test log generation scripts
 */

import { parseArgs } from 'node:util';

import type Bunyan from 'bunyan';
import type winston from 'winston';

// Transports POST OTLP to {endpoint}/v1/*, so only the origin matters; a
// legacy value like http://host:4000/api/logs still works.
export const API_URL = new URL(process.env.API_URL || 'http://localhost:4000').origin;

export const defaultChannels = [
  'API',
  'Worker1',
  'Worker2',
  'Worker3',
  'Worker4',
  'Worker5',
  'Worker6',
  'Worker7',
] as const;

export const namespaces = ['init', 'processing', 'shutdown', 'cache', 'worker', 'scheduler'];

export const levelNames = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

export type LevelName = (typeof levelNames)[number];

export const messages = [
  'Processing request',
  'Database query completed',
  'User authenticated',
  'Cache hit',
  'Cache miss',
  'Connection established',
  'Task completed successfully',
  'Retrying operation',
  'Configuration loaded',
  'Service started',
  'Webhook received',
  'Email sent',
  'File uploaded',
  'Payment processed',
  'Notification dispatched',
];

/** A JSON-like value a smoke test attaches to a log. */
export type ExtraValue = string | number | ExtraValue[] | { [key: string]: ExtraValue };

export interface LogExtras {
  [key: string]: ExtraValue;
}

// Fixed extras used by the published-package smoke tests
export const npmTestExtras: readonly LogExtras[] = [
  { userId: 'user_001', requestId: 'req_abc123' },
  { userId: 'user_002', duration: 150 },
  { requestId: 'req_xyz789', metadata: { env: 'test' } },
  { error: { message: 'Test error', code: 'ERR_TEST' } },
];

export const userIds = ['user_001', 'user_002', 'user_003', 'user_admin', 'user_guest'];

export function randomElement<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function randomRequestId(): string {
  return `req_${Math.random().toString(36).substring(2, 10)}`;
}

export function randomDuration(): number {
  return Math.floor(Math.random() * 2000);
}

export function generateRandomExtras(level: string): LogExtras {
  const extras: LogExtras = {};

  if (Math.random() > 0.5) {
    extras.userId = randomElement(userIds);
  }

  if (Math.random() > 0.5) {
    extras.requestId = randomRequestId();
  }

  if (Math.random() > 0.5) {
    extras.duration = randomDuration();
  }

  if (Math.random() > 0.7) {
    extras.metadata = {
      version: '1.0.0',
      environment: randomElement(['dev', 'staging', 'production']),
      region: randomElement(['us-east-1', 'eu-west-1', 'ap-south-1']),
    };
  }

  if ((level === 'error' || level === 'fatal') && Math.random() > 0.3) {
    extras.error = {
      message: 'Something went wrong',
      code: randomElement(['ERR_TIMEOUT', 'ERR_NOT_FOUND', 'ERR_UNAUTHORIZED', 'ERR_INTERNAL']),
      stack: 'Error: Something went wrong\n    at process (/app/index.js:42:15)',
    };
  }

  return extras;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ScriptOptions {
  count: number;
  delay: number;
  name?: string;
  channels: readonly string[];
}

export function parseScriptArgs(defaultCh: readonly string[]): ScriptOptions {
  const { values } = parseArgs({
    options: {
      count: { type: 'string', short: 'c', default: '5' },
      delay: { type: 'string', short: 'd', default: '100' },
      name: { type: 'string', short: 'n' },
      channel: { type: 'string', short: 'C' },
    },
  });

  const channels = values.channel
    ? values.channel.split(',').map((c: string) => c.trim())
    : defaultCh;

  return {
    count: parseInt(values.count!, 10),
    delay: parseInt(values.delay!, 10),
    name: values.name,
    channels,
  };
}

export function printConfig(options: ScriptOptions): void {
  console.log(`Inserting ${options.count} logs per channel (${options.channels.join(', ')})`);
  console.log(`Delay between logs: ${options.delay}ms`);
  console.log(`API URL: ${API_URL}`);
  console.log(`Name: ${options.name || 'random'}\n`);
}

/** Create one logger per channel, keyed by channel name. */
export function createChannelLoggers<L>(
  channels: readonly string[],
  create: (channel: string) => L,
): Record<string, L> {
  return Object.fromEntries(channels.map((channel) => [channel, create(channel)]));
}

/**
 * Send `options.count` rounds of random-level logs to every channel, pacing
 * them by `options.delay`, then wait for the transports to flush.
 */
export async function sendTestLogs(
  options: ScriptOptions,
  send: (channel: string, level: LevelName, message: string) => void,
): Promise<void> {
  for (let i = 0; i < options.count; i++) {
    for (const channel of options.channels) {
      const level = randomElement(levelNames);
      send(channel, level, randomElement(messages));
      console.log(`[${channel}] Sent log #${i + 1} (level: ${level})`);

      if (options.delay > 0) {
        await sleep(options.delay);
      }
    }
  }

  // Wait for the transport to flush
  await sleep(2000);
}

// Winston has no trace or fatal level
export const winstonLevels: Record<LevelName, string> = {
  trace: 'silly',
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
  fatal: 'error',
};

/** Options every Abbacchio transport takes in these scripts. */
interface AbbacchioTransportOptions {
  endpoint: string;
  serviceName: string;
}

/**
 * One winston logger per channel, printing to the console and shipping to
 * Abbacchio. The winston module and the Abbacchio transport class are passed
 * in so each script decides where they resolve from (local build or
 * published package).
 */
export function createWinstonLoggers(
  w: typeof winston,
  AbbacchioTransport: new (opts: AbbacchioTransportOptions) => winston.transport,
  channels: readonly string[],
): Record<string, winston.Logger> {
  return createChannelLoggers(channels, (channel) =>
    w.createLogger({
      level: 'silly', // Enable all levels
      format: w.format.combine(w.format.timestamp(), w.format.json()),
      transports: [
        new w.transports.Console({
          format: w.format.combine(w.format.colorize(), w.format.simple()),
        }),
        new AbbacchioTransport({ endpoint: API_URL, serviceName: channel }),
      ],
    }),
  );
}

/**
 * One bunyan logger per channel, printing to stdout and writing to the
 * Abbacchio stream. Like createWinstonLoggers, the modules are passed in.
 */
export function createBunyanLoggers(
  bunyan: typeof Bunyan,
  // The transport types `level` as string | number, looser than bunyan's LogLevel
  bunyanStream: (
    opts: AbbacchioTransportOptions & { level: string },
  ) => Omit<Bunyan.Stream, 'level'> & { level?: string | number },
  options: ScriptOptions,
): Record<string, Bunyan> {
  return createChannelLoggers(options.channels, (channel) =>
    bunyan.createLogger({
      name: options.name || randomElement(namespaces),
      streams: [
        { stream: process.stdout, level: 'trace' },
        // SAFETY: a raw-type stream entry; @types/bunyan types only the plain
        // stream form, but bunyan accepts { type: 'raw', stream: Writable }
        bunyanStream({ endpoint: API_URL, serviceName: channel, level: 'trace' }) as Bunyan.Stream,
      ],
    }),
  );
}
