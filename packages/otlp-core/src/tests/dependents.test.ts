import { describe, expect, it } from 'bun:test';

import browserTransport from '../../../browser-transport/package.json';
import transport from '../../../transport/package.json';
import core from '../../package.json';

// The transports pin the exact core version, not workspace:*, because npm
// publish does not rewrite workspace ranges. scripts/bump-version.js moves the
// pin with every release; a forgotten one would install an old core.
describe('dependents', () => {
  it.each([
    ['@abbacchio/transport', transport.dependencies['@abbacchio/otlp-core']],
    ['@abbacchio/browser-transport', browserTransport.dependencies['@abbacchio/otlp-core']],
  ])('%s accepts the current core version', (_name, range) => {
    expect(Bun.semver.satisfies(core.version, range)).toBe(true);
  });
});
