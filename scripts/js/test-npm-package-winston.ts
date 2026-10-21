#!/usr/bin/env bun
/**
 * Test @abbacchio/transport winston integration from npm
 *
 * First install the package: npm install -g @abbacchio/transport winston
 * Or in any directory: npm install @abbacchio/transport winston
 *
 * Usage: bun scripts/js/test-npm-package-winston.ts [options]
 *   --count <n>       Number of logs per channel (default: 5)
 *   --delay <ms>      Delay between logs in ms (default: 100)
 *   --name <name>     Log name/namespace (default: random)
 *   --channel <name>  Channel name(s), comma-separated (default: npm-test-winston)
 */

import winston from 'winston';
// @ts-expect-error - resolved by bun workspace
import { AbbacchioWinstonTransport } from '@abbacchio/transport/transports/winston';
import {
  namespaces,
  npmTestExtras,
  parseScriptArgs,
  printConfig,
  randomElement,
  createWinstonLoggers,
  sendTestLogs,
  winstonLevels,
} from './test-utils';

async function main() {
  const options = parseScriptArgs(['npm-test-winston']);
  printConfig(options);

  console.log('Creating loggers for channels:', options.channels.join(', '));

  const loggers = createWinstonLoggers(
    winston,
    AbbacchioWinstonTransport,
    options.channels
  );

  await sendTestLogs(options, (channel, level, message) => {
    const extraData = {
      ...randomElement(npmTestExtras),
      namespace: options.name || randomElement(namespaces),
    };

    loggers[channel].log(winstonLevels[level], message, extraData);
  });

  // Close all loggers
  for (const logger of Object.values(loggers)) {
    logger.close();
  }

  console.log('\nDone!');
}

main().catch(console.error);
