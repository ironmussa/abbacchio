import { describe, expect, it } from 'bun:test';

import { accountRoutes } from '../../src/access/account-routes.js';
import type { Accounts } from '../../src/access/accounts.js';
import {
  keyPermissions,
  ROUTE_ACCESS,
  rolePermissions,
  routeAccess,
} from '../../src/access/permissions.js';
import routes from '../../src/routes/index.js';

/** Every API route the server can answer, without its middleware. */
const declared = [...routes.routes, ...accountRoutes({} as Accounts).routes]
  .values()
  .filter((route) => route.method !== 'ALL' && /^\/(api|v1)\//.test(route.path))
  .map((route) => `${route.method} ${route.path}`)
  .toArray();

const undeclared = (table: ReadonlySet<string>) => declared.filter((route) => !table.has(route));

describe('route permissions', () => {
  it('names what every API route needs', () => {
    expect(declared.length).toBeGreaterThan(20);
    expect(undeclared(new Set(ROUTE_ACCESS.keys()))).toEqual([]);
  });

  it('would notice a route left out of the table', () => {
    const table = new Set(ROUTE_ACCESS.keys());

    table.delete('POST /api/sql');

    expect(undeclared(table)).toEqual(['POST /api/sql']);
  });

  it('has no entry for a route that does not exist', () => {
    expect([...ROUTE_ACCESS.keys()].filter((route) => !declared.includes(route))).toEqual([]);
  });

  it('matches parameters, and HEAD as GET', () => {
    expect(routeAccess('PATCH', '/api/users/abc')).toBe('admin');
    expect(routeAccess('POST', '/api/users/abc/password')).toBe('admin');
    expect(routeAccess('DELETE', '/api/keys/')).toBeUndefined();
    expect(routeAccess('HEAD', '/api/logs')).toBe('read');
    expect(routeAccess('PUT', '/api/logs')).toBeUndefined();
  });

  it('narrows a key to what its owner may do now', () => {
    expect(rolePermissions('app', false)).toEqual(['write']);
    expect(keyPermissions('reader', false, ['read', 'write'])).toEqual(['read']);
    expect(keyPermissions('reader', true, ['write'])).toEqual(['write']);
    expect(keyPermissions('admin', true, ['read', 'write', 'delete'])).toEqual(['read', 'write']);
    expect(keyPermissions('app', true, ['read', 'write'])).toEqual(['write']);
  });
});
