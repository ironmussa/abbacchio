/**
 * What each role may do, and what each route needs. A route missing from
 * ROUTE_ACCESS is refused in users mode, so a new one must be added here.
 */

export type Permission = 'read' | 'write' | 'delete';

export type Role = 'admin' | 'reader' | 'app';

/** What an API key can be given; deleting always needs a signed-in admin. */
export type KeyPermission = Exclude<Permission, 'delete'>;

/**
 * - a permission: any credentials that have it
 * - `public`: no credentials
 * - `password-change`: a signed-in person, even with a temporary password
 * - `session`: a signed-in person
 * - `admin`: a signed-in admin
 */
export type RouteAccess = Permission | 'public' | 'password-change' | 'session' | 'admin';

export const ROUTE_ACCESS: ReadonlyMap<string, RouteAccess> = new Map([
  ['POST /api/logs', 'write'],
  ['POST /v1/logs', 'write'],
  ['POST /v1/metrics', 'write'],
  ['POST /v1/traces', 'write'],

  ['GET /api/logs', 'read'],
  ['GET /api/logs/counts', 'read'],
  ['GET /api/channels', 'read'],
  ['GET /api/metrics', 'read'],
  ['GET /api/traces', 'read'],
  ['GET /api/stats', 'read'],
  ['GET /api/stream', 'read'],
  ['GET /api/compare', 'read'],
  ['GET /api/changes', 'read'],
  ['GET /api/versions', 'read'],
  ['GET /api/monitor/findings', 'read'],
  ['POST /api/sql', 'read'],

  ['DELETE /api/logs', 'delete'],
  ['DELETE /api/channels', 'delete'],

  ['GET /api/auth/me', 'public'],
  ['POST /api/auth/sign-in', 'public'],
  ['POST /api/auth/sign-out', 'public'],
  ['POST /api/auth/password', 'password-change'],

  ['GET /api/keys', 'session'],
  ['POST /api/keys', 'session'],
  ['DELETE /api/keys/:id', 'session'],

  ['GET /api/users', 'admin'],
  ['POST /api/users', 'admin'],
  ['PATCH /api/users/:id', 'admin'],
  ['DELETE /api/users/:id', 'admin'],
  ['POST /api/users/:id/password', 'admin'],
]);

const PATTERNS = [...ROUTE_ACCESS].map(([route, access]) => ({
  segments: route.split('/'),
  access,
}));

/** What a request needs, or undefined when no route in the table matches it. */
export function routeAccess(method: string, path: string): RouteAccess | undefined {
  // Hono answers HEAD with the GET handler.
  const route = `${method === 'HEAD' ? 'GET' : method} ${path}`;
  const exact = ROUTE_ACCESS.get(route);

  if (exact) return exact;

  const segments = route.split('/');

  return PATTERNS.find(
    (pattern) =>
      pattern.segments.length === segments.length &&
      pattern.segments.every((part, i) =>
        part.startsWith(':') ? segments[i] !== '' : part === segments[i],
      ),
  )?.access;
}

/** Permissions of a signed-in person, or the most a key of this owner can have. */
export function rolePermissions(role: Role, canWrite: boolean): Permission[] {
  switch (role) {
    case 'admin':
      return ['read', 'write', 'delete'];
    case 'reader':
      return canWrite ? ['read', 'write'] : ['read'];
    case 'app':
      return ['write'];
  }
}

export function keyPermissions(
  role: Role,
  canWrite: boolean,
  granted: readonly string[],
): KeyPermission[] {
  const allowed = rolePermissions(role, canWrite);

  return (['read', 'write'] as const).filter(
    (permission) => allowed.includes(permission) && granted.includes(permission),
  );
}
