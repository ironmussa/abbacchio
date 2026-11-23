#!/usr/bin/env bun
/**
 * Test @abbacchio/transport bunyan integration from npm
 *
 * First install the package: npm install -g @abbacchio/transport bunyan
 * Or in any directory: npm install @abbacchio/transport bunyan
 *
 * Usage: bun scripts/js/test-npm-package-bunyan.ts [options]
 *   --count <n>       Number of logs per channel (default: 5)
 *   --delay <ms>      Delay between logs in ms (default: 100)
 *   --name <name>     Log name/namespace (default: random)
 *   --channel <name>  Channel name(s), comma-separated (default: npm-test-bunyan)
 */

// @ts-expect-error - resolved by bun workspace
import { bunyanStream } from '@abbacchio/transport/transports/bunyan';
import bunyan from 'bunyan';

import {
  npmTestExtras,
  parseScriptArgs,
  printConfig,
  randomElement,
  createBunyanLoggers,
  sendTestLogs,
} from './test-utils';

async function main() {
  const options = parseScriptArgs(['npm-test-bunyan']);
  printConfig(options);

  console.log('Creating loggers for channels:', options.channels.join(', '));

  const loggers = createBunyanLoggers(bunyan, bunyanStream, options);

  await sendTestLogs(options, (channel, level, message) => {
    loggers[channel][level]({ ...randomElement(npmTestExtras) }, message);
  });

  console.log('\nDone!');
}

main().catch(console.error);
