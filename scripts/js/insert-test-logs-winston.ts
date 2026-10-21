#!/usr/bin/env bun
/**
 * Script to insert test logs into abbacchio using winston transport
 *
 * Usage: bun scripts/js/insert-test-logs-winston.ts [options]
 *   --count <n>       Number of logs per channel (default: 5)
 *   --delay <ms>      Delay between logs in ms (default: 100)
 *   --name <name>     Log name/namespace (default: random)
 *   --channel <name>  Channel name(s), comma-separated (default: optimus,bumblebee,jazz)
 */

import winston from 'winston';
import { AbbacchioWinstonTransport } from '../../packages/transport/dist/transports/winston.js';
import {
  defaultChannels,
  namespaces,
  randomElement,
  generateRandomExtras,
  parseScriptArgs,
  printConfig,
  createWinstonLoggers,
  sendTestLogs,
  winstonLevels,
} from './test-utils';

async function main() {
  const options = parseScriptArgs(defaultChannels);
  printConfig(options);

  const loggers = createWinstonLoggers(
    winston,
    AbbacchioWinstonTransport,
    options.channels
  );

  await sendTestLogs(options, (channel, level, message) => {
    const logData = {
      ...generateRandomExtras(level),
      namespace: options.name || randomElement(namespaces),
    };

    loggers[channel].log(winstonLevels[level], message, logData);
  });

  // Close all loggers
  for (const logger of Object.values(loggers)) {
    logger.close();
  }

  console.log('\nDone!');
}

main().catch(console.error);
