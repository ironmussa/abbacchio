import { describe, it, expect } from 'bun:test';
import { embeddedMonitorSettings } from '../../src/monitor/with-server.js';

describe('embeddedMonitorSettings', () => {
  it('samples the browser by default in development', () => {
    const defaults = { intervalMs: 30_000, processName: 'chrome', cdpPort: undefined, channel: 'chrome-monitor' };

    expect(embeddedMonitorSettings({})).toEqual(defaults);
    expect(embeddedMonitorSettings({ NODE_ENV: 'development' })).toEqual(defaults);
  });

  // A deployed server, a test run, `sandbox` and `bench` (which set production): the host's browser is nobody's subject.
  it('stays off outside development', () => {
    expect(embeddedMonitorSettings({ NODE_ENV: 'production' })).toBeUndefined();
    expect(embeddedMonitorSettings({ NODE_ENV: 'test' })).toBeUndefined();
  });

  it('follows MONITOR_CHROME over the environment', () => {
    expect(embeddedMonitorSettings({ MONITOR_CHROME: 'false' })).toBeUndefined();
    expect(embeddedMonitorSettings({ NODE_ENV: 'production', MONITOR_CHROME: 'true' })).toBeDefined();
    expect(embeddedMonitorSettings({ MONITOR_CHROME: 'yes' })).toBeUndefined();
  });

  it('reads the interval, browser, debugging port and channel', () => {
    const settings = embeddedMonitorSettings({
      MONITOR_CHROME_INTERVAL: '10',
      MONITOR_CHROME_PROCESS: 'msedge',
      MONITOR_CHROME_CDP_PORT: '9222',
      MONITOR_CHROME_CHANNEL: 'edge',
    });

    expect(settings).toEqual({ intervalMs: 10_000, processName: 'msedge', cdpPort: 9222, channel: 'edge' });
  });

  it('falls back to the default for a value it cannot use', () => {
    const settings = embeddedMonitorSettings({
      MONITOR_CHROME_INTERVAL: '0',
      MONITOR_CHROME_PROCESS: 'chrome"; rm -rf',
      MONITOR_CHROME_CDP_PORT: '99999',
    });

    expect(settings).toEqual({ intervalMs: 30_000, processName: 'chrome', cdpPort: undefined, channel: 'chrome-monitor' });
  });
});
