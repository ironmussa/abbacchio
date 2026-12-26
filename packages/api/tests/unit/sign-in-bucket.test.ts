import { expect, it } from 'bun:test';

import { signInBucket } from '../../src/access/account-routes.js';

it('counts an IPv6 network as one client, and an IPv4 address alone', () => {
  expect(signInBucket('203.0.113.7')).toBe('203.0.113.7');
  expect(signInBucket('::ffff:203.0.113.7')).toBe('::ffff:203.0.113.7');
  expect(signInBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2');
  expect(signInBucket('2001:0db8:1:2::9')).toBe('2001:db8:1:2');
  expect(signInBucket('2001:db8::1')).toBe('2001:db8:0:0');
  expect(signInBucket('::1')).toBe('0:0:0:0');
  expect(signInBucket('client_abc')).toBe('client_abc');
});
