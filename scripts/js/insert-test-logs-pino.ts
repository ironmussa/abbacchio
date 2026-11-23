#!/usr/bin/env bun
/**
 * Script to insert test logs into abbacchio using pino transport
 *
 * Usage: bun scripts/js/insert-test-logs-pino.ts [options]
 *   --count <n>       Number of logs per channel (default: 5)
 *   --delay <ms>      Delay between logs in ms (default: 100)
 *   --name <name>     Log name/namespace (default: random)
 *   --channel <name>  Channel name(s), comma-separated (default: optimus,bumblebee,jazz)
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import pino, { Logger } from 'pino';

import {
  API_URL,
  defaultChannels,
  namespaces,
  randomElement,
  generateRandomExtras,
  parseScriptArgs,
  printConfig,
  createChannelLoggers,
  sendTestLogs,
} from './test-utils';

// Resolve path to transport for pino (pino needs file paths, not package exports)
const __dirname = dirname(fileURLToPath(import.meta.url));
const transportPath = join(__dirname, '../../packages/transport/dist/transports/pino.js');

function createLogger(channel: string): Logger {
  return pino({
    level: 'trace',
    transport: {
      target: transportPath,
      options: {
        endpoint: API_URL,
        serviceName: channel,
      },
    },
  });
}

async function main() {
  const options = parseScriptArgs(defaultChannels);
  printConfig(options);

  const loggers = createChannelLoggers(options.channels, createLogger);

  await sendTestLogs(options, (channel, level, message) => {
    const logData = {
      ...generateRandomExtras(level),
      name: options.name || randomElement(namespaces),
    };

    loggers[channel][level](logData, message);
  });

  console.log('\nDone!');
}

main().catch(console.error);
