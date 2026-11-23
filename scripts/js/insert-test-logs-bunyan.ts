#!/usr/bin/env bun
/**
 * Script to insert test logs into abbacchio using bunyan transport
 *
 * Usage: bun scripts/js/insert-test-logs-bunyan.ts [options]
 *   --count <n>       Number of logs per channel (default: 5)
 *   --delay <ms>      Delay between logs in ms (default: 100)
 *   --name <name>     Log name/namespace (default: random)
 *   --channel <name>  Channel name(s), comma-separated (default: optimus,bumblebee,jazz)
 */

import bunyan from 'bunyan';

import { bunyanStream } from '../../packages/transport/dist/transports/bunyan.js';
import {
  defaultChannels,
  generateRandomExtras,
  parseScriptArgs,
  printConfig,
  createBunyanLoggers,
  sendTestLogs,
} from './test-utils';

async function main() {
  const options = parseScriptArgs(defaultChannels);
  printConfig(options);

  const loggers = createBunyanLoggers(bunyan, bunyanStream, options);

  await sendTestLogs(options, (channel, level, message) => {
    loggers[channel][level](generateRandomExtras(level), message);
  });

  console.log('\nDone!');
}

main().catch(console.error);
