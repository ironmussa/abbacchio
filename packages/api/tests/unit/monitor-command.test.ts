import { describe, it, expect } from 'bun:test';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

import {
  checkExitCode,
  chromeBanner,
  formatCheckReport,
  heapSnapshotPath,
  monitorDestination,
  parseCheckCommand,
  parseChromeCommand,
  parseHeapCommand,
  runMonitorCommand,
  type CheckReport,
  type Fail,
} from '../../src/monitor/command.js';

/** The command line's `fail` ends the process; this one throws what it was told. */
const fail: Fail = (message) => {
  throw new Error(message);
};

const NO_ENV = {};

function report(overrides: Partial<CheckReport> = {}): CheckReport {
  return { samples: 12, truncated: false, findings: [], ...overrides };
}

describe('monitorDestination', () => {
  it('defaults to the local server and the chrome-monitor channel', () => {
    expect(monitorDestination({}, fail, NO_ENV)).toEqual({
      url: 'http://localhost:4000',
      channel: 'chrome-monitor',
      apiKey: undefined,
    });
  });

  it('takes the address and the key from the environment, and the flag over both', () => {
    const env = { ABBACCHIO_URL: 'https://logs.test/', ABBACCHIO_API_KEY: 'secret' };

    expect(monitorDestination({}, fail, env)).toEqual({
      url: 'https://logs.test',
      channel: 'chrome-monitor',
      apiKey: 'secret',
    });
    expect(
      monitorDestination({ url: 'http://other.test:4000//', channel: 'tabs' }, fail, env),
    ).toEqual({ url: 'http://other.test:4000', channel: 'tabs', apiKey: 'secret' });
  });

  it('refuses an address that is not http', () => {
    expect(() => monitorDestination({ url: 'localhost:4000' }, fail, NO_ENV)).toThrow(
      '--url must start with http:// or https://',
    );
  });
});

describe('monitor chrome flags', () => {
  it('samples process memory every 30 seconds by default', () => {
    const command = parseChromeCommand([], fail, NO_ENV);

    expect(command).toEqual({
      destination: { url: 'http://localhost:4000', channel: 'chrome-monitor', apiKey: undefined },
      intervalMs: 30_000,
      processName: 'chrome',
      cdpPort: undefined,
      countAnimations: true,
      profile: false,
      quiet: false,
    });
    expect(chromeBanner(command)).toBe(
      'Sampling "chrome" every 30s into http://localhost:4000 (channel chrome-monitor); process memory only (no --cdp-port)',
    );
  });

  it('reads every flag', () => {
    const command = parseChromeCommand(
      [
        '--url',
        'http://logs.test',
        '--channel',
        'edge',
        '--interval',
        '5',
        '--process',
        'msedge',
        '--cdp-port',
        '9222',
        '--no-animations',
        '--profile',
        '-q',
      ],
      fail,
      NO_ENV,
    );

    expect(command).toEqual({
      destination: { url: 'http://logs.test', channel: 'edge', apiKey: undefined },
      intervalMs: 5000,
      processName: 'msedge',
      cdpPort: '9222',
      countAnimations: false,
      profile: true,
      quiet: true,
    });
    expect(chromeBanner(command)).toBe(
      'Sampling "msedge" every 5s into http://logs.test (channel edge); tabs through port 9222, with a CPU profile of each tab',
    );
  });

  it('refuses flags it cannot run with', () => {
    const parse =
      (...args: string[]) =>
      () =>
        parseChromeCommand(args, fail, NO_ENV);

    expect(parse('--cdp-port', '0')).toThrow('invalid --cdp-port "0"');
    expect(parse('--cdp-port', '70000')).toThrow('invalid --cdp-port "70000"');
    expect(parse('--cdp-port', 'abc')).toThrow('invalid --cdp-port "abc"');
    expect(parse('--profile')).toThrow('--profile needs --cdp-port');
    expect(parse('--process', 'chrome;rm')).toThrow('invalid --process "chrome;rm"');
    expect(parse('--interval', '0')).toThrow('--interval must be a positive integer');
    expect(parse('--url', 'ftp://logs.test')).toThrow('--url must start with');
    expect(parse('--nope')).toThrow('--nope');
    expect(parse('extra')).toThrow();
  });
});

describe('monitor check flags and output', () => {
  it('reads the last 30 minutes by default', () => {
    expect(parseCheckCommand([], fail, NO_ENV)).toEqual({
      destination: { url: 'http://localhost:4000', channel: 'chrome-monitor', apiKey: undefined },
      windowMinutes: 30,
      json: false,
    });
  });

  it('reads every flag', () => {
    const command = parseCheckCommand(['--window', '5', '--json', '--channel', 'edge'], fail, {
      ABBACCHIO_API_KEY: 'secret',
    });

    expect(command).toEqual({
      destination: { url: 'http://localhost:4000', channel: 'edge', apiKey: 'secret' },
      windowMinutes: 5,
      json: true,
    });
  });

  it('refuses a window that is not a positive integer', () => {
    expect(() => parseCheckCommand(['--window', '1.5'], fail, NO_ENV)).toThrow(
      '--window must be a positive integer',
    );
  });

  it('asks whether the monitor runs when the window has no samples', () => {
    const empty = report({ samples: 0 });

    expect(formatCheckReport(empty, 'chrome-monitor', 30)).toEqual([
      'No samples in channel "chrome-monitor" in the last 30 minutes. Is "abbacchio monitor chrome" running?',
    ]);
    expect(checkExitCode(empty)).toBe(3);
  });

  it('says so when nothing was found', () => {
    const clean = report({ coverage: { tabs: true, profiles: true } });

    expect(formatCheckReport(clean, 'chrome-monitor', 30)).toEqual([
      'Nothing found in 12 samples of the last 30 minutes.',
    ]);
    expect(checkExitCode(clean)).toBe(0);
  });

  it('lists each finding with its details', () => {
    const found = report({
      findings: [
        { rule: 'memory-high', message: 'renderer pid 1 holds 3,000 MB, above 2,048 MB.' },
        {
          rule: 'main-thread-busy',
          message: 'The main thread of /grid was 40% busy through the window.',
          details: ['3 × spin in view'],
        },
      ],
    });

    expect(formatCheckReport(found, 'chrome-monitor', 10)).toEqual([
      '2 finding(s) in 12 samples of the last 10 minutes:',
      '  [memory-high] renderer pid 1 holds 3,000 MB, above 2,048 MB.',
      '  [main-thread-busy] The main thread of /grid was 40% busy through the window.',
      '      3 × spin in view',
    ]);
    expect(checkExitCode(found)).toBe(1);
  });

  it('says what was not read, tabs before profiles', () => {
    const noTabs = formatCheckReport(report({ coverage: { tabs: false } }), 'chrome-monitor', 30);

    const noProfiles = formatCheckReport(
      report({ coverage: { tabs: true, profiles: false } }),
      'chrome-monitor',
      30,
    );

    expect(noTabs).toHaveLength(2);
    expect(noTabs[1]).toStartWith('No tab was sampled');
    expect(noTabs[1]).toEndWith('MONITOR_CHROME_CDP_PORT for the one the server runs).');
    expect(noProfiles).toHaveLength(2);
    expect(noProfiles[1]).toStartWith('No CPU profile was taken');
    expect(noProfiles[1]).toEndWith('--profile (or MONITOR_CHROME_PROFILE=true).');
  });
});

describe('monitor heap flags', () => {
  it('takes a snapshot through the debugging port into a temporary file', () => {
    const command = parseHeapCommand(['--cdp-port', '9222', '--page', 'grid'], fail, NO_ENV);

    expect(command).toEqual({
      destination: { url: 'http://localhost:4000', channel: 'chrome-monitor', apiKey: undefined },
      cdpPort: '9222',
      page: 'grid',
      file: undefined,
      keep: undefined,
      store: true,
      json: false,
    });
    expect(heapSnapshotPath(command, 1700)).toBe(
      resolve(join(tmpdir(), 'abbacchio-heap-1700.heapsnapshot')),
    );
  });

  it('keeps the snapshot where asked, and reads a saved one where it is', () => {
    const kept = parseHeapCommand(
      ['--cdp-port', '9222', '--keep', 'tab.heapsnapshot'],
      fail,
      NO_ENV,
    );

    const saved = parseHeapCommand(
      ['--file', 'old.heapsnapshot', '--no-store', '--json'],
      fail,
      {},
    );

    expect(heapSnapshotPath(kept, 0)).toBe(resolve('tab.heapsnapshot'));
    expect(heapSnapshotPath(saved, 0)).toBe(resolve('old.heapsnapshot'));
    expect(saved).toMatchObject({ cdpPort: undefined, store: false, json: true });
  });

  it('refuses flags it cannot run with', () => {
    const parse =
      (...args: string[]) =>
      () =>
        parseHeapCommand(args, fail, NO_ENV);

    const either = 'monitor heap needs either --cdp-port <n> or --file <path>';
    const taken = '--keep and --page apply to a snapshot taken with --cdp-port';

    expect(parse()).toThrow(either);
    expect(parse('--cdp-port', '9222', '--file', 'a.heapsnapshot')).toThrow(either);
    expect(parse('--cdp-port', '99999')).toThrow('invalid --cdp-port "99999"');
    expect(parse('--file', 'a.heapsnapshot', '--keep', 'b.heapsnapshot')).toThrow(taken);
    expect(parse('--file', 'a.heapsnapshot', '--page', 'grid')).toThrow(taken);
    expect(parse('--file', 'a.heapsnapshot', '--url', 'nope')).toThrow('--url must start with');
  });
});

describe('abbacchio monitor', () => {
  it('needs to be told which command to run', async () => {
    const needs = 'monitor needs "chrome", "check" or "heap"';

    await expect(runMonitorCommand([], fail)).rejects.toThrow(needs);
    await expect(runMonitorCommand(['firefox'], fail)).rejects.toThrow(needs);
  });

  it('hands the rest of the line to the command', async () => {
    await expect(runMonitorCommand(['heap'], fail)).rejects.toThrow('monitor heap needs either');
    await expect(runMonitorCommand(['check', '--window', 'x'], fail)).rejects.toThrow(
      '--window must be',
    );
    await expect(runMonitorCommand(['chrome', '--profile'], fail)).rejects.toThrow(
      '--profile needs',
    );
  });
});
