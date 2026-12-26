/**
 * Decides who makes each request and whether they may. The server and the
 * tests use this same middleware.
 */
import { createHash, timingSafeEqual } from 'crypto';

import type { Context, Hono, MiddlewareHandler } from 'hono';

import { isLoopbackOrigin } from '../lib/cors-origin.js';
import type { Account, Accounts } from './accounts.js';
import {
  keyPermissions,
  rolePermissions,
  routeAccess,
  type Permission,
  type RouteAccess,
} from './permissions.js';
import type { AccessSettings } from './settings.js';

/** Who makes a request in users mode. */
export type Principal =
  /** The configured API_KEY: telemetry only. */
  | { kind: 'server-key'; permissions: readonly Permission[] }
  | { kind: 'api-key'; account: Account; permissions: readonly Permission[] }
  | { kind: 'session'; account: Account; permissions: readonly Permission[] };

export type Access =
  | { mode: 'open' }
  | { mode: 'key'; apiKey: string }
  | { mode: 'users'; authenticator: Authenticator; routes: Hono; close: () => void };

const digest = (value: string) => createHash('sha256').update(value).digest();

const KEY_CACHE_MS = 10_000;
const KEY_CACHE_SIZE = 1_000;

interface CachedKey {
  principal: Principal;
  /** When the entry, or the key itself, stops being valid. */
  until: number;
}

export class Authenticator {
  /** Verified keys by hash: verifying one takes about 1 ms and a write. */
  private keys = new Map<string, CachedKey>();
  /** Counts the changes, to drop a verification that one overtook. */
  private changes = 0;
  private readonly serverKey: Buffer | undefined;

  constructor(
    private readonly accounts: Accounts,
    private readonly settings: Extract<AccessSettings, { mode: 'users' }>,
  ) {
    this.serverKey = settings.apiKey ? digest(settings.apiKey) : undefined;
    accounts.onChange(() => {
      this.changes++;
      this.keys.clear();
    });
  }

  /** True when a page of this origin may act for a signed-in person. */
  isOwnOrigin(origin: string | undefined): boolean {
    const { publicUrl, allowLoopback } = this.settings.users;

    if (!origin) return false;

    return origin === publicUrl || (allowLoopback && isLoopbackOrigin(origin));
  }

  /** Who sent these headers, or null. A wrong key is refused even beside a good cookie. */
  async principal(headers: Headers): Promise<Principal | null> {
    const key = headers.get('X-API-KEY');

    if (key !== null) return this.keyPrincipal(key);

    if (!headers.has('Cookie')) return null;

    const account = (await this.accounts.session(headers))?.account;

    if (!account) return null;

    return {
      kind: 'session',
      account,
      permissions: rolePermissions(account.role, account.canWrite),
    };
  }

  private async keyPrincipal(key: string): Promise<Principal | null> {
    const hashed = digest(key);

    // Hashes have one length, so the comparison always takes the same time.
    if (this.serverKey && timingSafeEqual(hashed, this.serverKey)) {
      return { kind: 'server-key', permissions: ['read', 'write', 'delete'] };
    }

    const hash = hashed.toString('base64');
    const cached = this.keys.get(hash);

    if (cached && Date.now() < cached.until) return cached.principal;

    const changes = this.changes;
    const verified = await this.accounts.verifyKey(key);

    if (!verified) return null;

    const { info, owner } = verified;

    const principal: Principal = {
      kind: 'api-key',
      account: owner,
      permissions: keyPermissions(owner.role, owner.canWrite, info.permissions),
    };

    // A change during the verification may have revoked it: do not remember it.
    if (changes === this.changes) {
      if (this.keys.size >= KEY_CACHE_SIZE) this.keys.clear();

      this.keys.set(hash, {
        principal,
        until: Math.min(Date.now() + KEY_CACHE_MS, info.expiresAt?.getTime() ?? Infinity),
      });
    }

    return principal;
  }
}

interface Refusal {
  status: 401 | 403;
  error: string;
  code: string;
  message: string;
}

const forbidden = (code: string, message: string): Refusal => ({
  status: 403,
  error: 'Forbidden',
  code,
  message,
});

const UNAUTHORIZED: Refusal = {
  status: 401,
  error: 'Unauthorized',
  code: 'UNAUTHORIZED',
  message: 'Sign in or send a valid API key',
};

/** Why this principal may not use a route, or null when it may. */
function refusal(principal: Principal, needed: RouteAccess | undefined): Refusal | null {
  if (needed === undefined) return forbidden('UNKNOWN_ROUTE', 'This route does not exist');

  const pending = principal.kind !== 'server-key' && principal.account.mustChangePassword;

  if (pending && needed !== 'password-change') {
    return forbidden('PASSWORD_CHANGE_REQUIRED', 'Choose a new password first');
  }

  switch (needed) {
    case 'public':
      return null;
    case 'password-change':
    case 'session':
      return principal.kind === 'session'
        ? null
        : forbidden('SESSION_REQUIRED', 'Sign in to do this: API keys cannot');
    case 'admin':
      if (principal.kind !== 'session') {
        return forbidden('SESSION_REQUIRED', 'Sign in to do this: API keys cannot');
      }

      return principal.account.role === 'admin'
        ? null
        : forbidden('ADMIN_REQUIRED', 'Only an admin can do this');
    default:
      return principal.permissions.includes(needed)
        ? null
        : forbidden('PERMISSION_REQUIRED', `These credentials do not have ${needed} permission`);
  }
}

const refuse = (c: Context, { status, ...body }: Refusal) => c.json(body, status);

const PRINCIPAL = 'principal';
const RECHECK = 'recheckAccess';

/** The principal of a request the middleware let through in users mode. */
export function getPrincipal(c: Context): Principal | undefined {
  return c.get(PRINCIPAL);
}

/** Whether the request would still be allowed now, for responses that stay open. */
export async function stillAllowed(c: Context): Promise<boolean> {
  // SAFETY: only usersMiddleware sets it.
  const recheck = c.get(RECHECK) as (() => Promise<boolean>) | undefined;

  return recheck ? recheck() : true;
}

function usersMiddleware(authenticator: Authenticator): MiddlewareHandler {
  return async (c, next) => {
    const needed = routeAccess(c.req.method, c.req.path);
    const { headers } = c.req.raw;
    const reads = c.req.method === 'GET' || c.req.method === 'HEAD';

    const foreign = () =>
      refuse(c, forbidden('FOREIGN_ORIGIN', 'Requests from other websites are refused'));

    if (needed === 'public') {
      const origin = headers.get('Origin') ?? undefined;

      // A browser always names the origin here; a command line does not.
      return !reads && origin && !authenticator.isOwnOrigin(origin) ? foreign() : next();
    }

    const principal = await authenticator.principal(headers);

    if (!principal) return refuse(c, UNAUTHORIZED);

    if (principal.kind === 'session' && !reads) {
      if (!authenticator.isOwnOrigin(headers.get('Origin') ?? undefined)) return foreign();
    }

    const refused = refusal(principal, needed);

    if (refused) return refuse(c, refused);

    c.set(PRINCIPAL, principal);
    c.set(RECHECK, async () => {
      const now = await authenticator.principal(headers);

      if (now === null || refusal(now, needed) !== null) return false;

      c.set(PRINCIPAL, now);

      return true;
    });

    return next();
  };
}

function keyMiddleware(apiKey: string): MiddlewareHandler {
  const expected = digest(apiKey);

  return async (c, next) => {
    const key = c.req.header('X-API-KEY');

    // The dashboard asks it which mode the server is in.
    if (routeAccess(c.req.method, c.req.path) === 'public') return next();

    if (!key || !timingSafeEqual(digest(key), expected)) {
      return c.json({ error: 'Unauthorized', message: 'Valid API key required' }, 401);
    }

    return next();
  };
}

/** Guards `/api/*` and `/v1/*`. Undefined when the server is open. */
export function accessMiddleware(access: Access): MiddlewareHandler | undefined {
  switch (access.mode) {
    case 'open':
      return undefined;
    case 'key':
      return keyMiddleware(access.apiKey);
    case 'users':
      return usersMiddleware(access.authenticator);
  }
}
