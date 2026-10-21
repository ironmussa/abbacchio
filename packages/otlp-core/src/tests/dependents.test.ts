import { describe, expect, it } from 'bun:test';

import core from '../../package.json';
import browserTransport from '../../../browser-transport/package.json';
import transport from '../../../transport/package.json';

// The transports pin a semver range, not workspace:*, because npm publish does
// not rewrite workspace ranges. On 0.x a minor bump of core falls outside
// ^0.1.0, so a forgotten range update would silently install an old core.
describe('dependents', () => {
  it.each([
    ['@abbacchio/transport', transport.dependencies['@abbacchio/otlp-core']],
    ['@abbacchio/browser-transport', browserTransport.dependencies['@abbacchio/otlp-core']],
  ])('%s accepts the current core version', (_name, range) => {
    expect(Bun.semver.satisfies(core.version, range)).toBe(true);
  });
});
