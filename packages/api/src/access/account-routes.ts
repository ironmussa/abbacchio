/**
 * `/api/auth`, `/api/users` and `/api/keys`. What each route needs is in
 * permissions.ts; the middleware has checked it before a handler runs.
 */
import { Hono, type Context } from 'hono';

import { isJsonObject, isNumber, isString } from '../lib/guards.js';
import { limitBody } from '../middleware/body-limit.js';
import { getClientIp, RateLimiter } from '../middleware/rate-limiter.js';
import type { JsonObject, JsonValue } from '../types.js';
import { getPrincipal, stillAllowed } from './access.js';
import {
  AccountError,
  accessLost,
  isEmail,
  isKeyLifetime,
  type Account,
  type AccountChanges,
  type Accounts,
  type KeyInfo,
} from './accounts.js';
import { keyPermissions, rolePermissions, type KeyPermission, type Role } from './permissions.js';

const SIGN_IN_ATTEMPTS = { windowMs: 60_000, maxRequests: 10 };
const MAX_NAME_LENGTH = 64;

/** The largest real body is a key's or a person's: well under 1 KB. */
const MAX_BODY_BYTES = 16 * 1024;
const PERSON_KEY_DAYS = 90;

const invalid = (message: string) => new AccountError(400, 'INVALID_REQUEST', message);

async function readBody(c: Context): Promise<JsonObject> {
  const body: JsonValue = await c.req.json().catch(() => null);

  if (!isJsonObject(body)) throw invalid('The request body must be a JSON object');

  // The body may have taken long to arrive. This also reads the person's role again.
  if (!(await stillAllowed(c))) throw accessLost();

  return body;
}

function readText(body: JsonObject, field: string): string {
  const value = body[field];

  if (!isString(value) || value === '') throw invalid(`"${field}" is required`);

  return value;
}

function readName(body: JsonObject): string {
  const name = readText(body, 'name').trim();

  if (name === '' || name.length > MAX_NAME_LENGTH) {
    throw invalid(`"name" must have between 1 and ${MAX_NAME_LENGTH} characters`);
  }

  return name;
}

function readFlag(body: JsonObject, field: string): boolean | undefined {
  const value = body[field];

  if (value === undefined) return undefined;

  if (value !== true && value !== false) throw invalid(`"${field}" must be true or false`);

  return value;
}

function readRole(value: JsonValue | undefined): Role {
  if (value === 'admin' || value === 'reader' || value === 'app') return value;

  throw invalid('"role" must be admin, reader or app');
}

/** The signed-in person: these routes accept nothing else. */
function person(c: Context): Account {
  const principal = getPrincipal(c);

  if (principal?.kind !== 'session') throw new AccountError(401, 'UNAUTHORIZED', 'Sign in first');

  return principal.account;
}

const allowed = (c: Context) => () => stillAllowed(c);

function sendCookies(c: Context, cookies: Headers): void {
  for (const cookie of cookies.getSetCookie()) c.header('Set-Cookie', cookie, { append: true });
}

/** An IPv6 client usually owns a whole /64: count it as one address. */
export function signInBucket(address: string): string {
  if (!address.includes(':') || address.includes('.')) return address;

  const [head, tail] = address.split('::');
  const groups = head === '' ? [] : head.split(':');

  if (tail !== undefined) {
    const last = tail === '' ? [] : tail.split(':');

    while (groups.length + last.length < 8) groups.push('0');
    groups.push(...last);
  }

  return groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':');
}

const describeAccount = (account: Account) => ({
  id: account.id,
  name: account.name,
  email: account.role === 'app' ? null : account.email,
  role: account.role,
  canWrite: account.canWrite,
  blocked: account.blocked,
  mustChangePassword: account.mustChangePassword,
  createdAt: account.createdAt,
});

function authRoutes(accounts: Accounts): Hono {
  const routes = new Hono();
  const attempts = new RateLimiter(SIGN_IN_ATTEMPTS);

  /** Guessing a password costs an attempt, here and when changing it. */
  const takeAttempt = (c: Context) => {
    const bucket = signInBucket(getClientIp(c));

    if (attempts.tryConsume(bucket)) return null;

    c.header('Retry-After', String(Math.ceil(attempts.getRetryAfter(bucket) / 1000)));

    return c.json(
      { error: 'Too Many Requests', code: 'TOO_MANY_ATTEMPTS', message: 'Try again in a minute' },
      429,
    );
  };

  routes.get('/me', async (c) => {
    const session = await accounts.session(c.req.raw.headers, true);

    if (!session) return c.json({ mode: 'users', user: null });

    const { account, cookies } = session;
    sendCookies(c, cookies);

    return c.json({
      mode: 'users',
      user: {
        ...describeAccount(account),
        permissions: rolePermissions(account.role, account.canWrite),
      },
    });
  });

  routes.post('/sign-in', async (c) => {
    const limited = takeAttempt(c);

    if (limited) return limited;

    const body = await readBody(c);

    const cookies = await accounts.signIn(
      readText(body, 'email').trim(),
      readText(body, 'password'),
    );

    sendCookies(c, cookies);

    return c.json({ success: true });
  });

  routes.post('/sign-out', async (c) => {
    sendCookies(c, await accounts.signOut(c.req.raw.headers));

    return c.json({ success: true });
  });

  routes.post('/password', async (c) => {
    const limited = takeAttempt(c);

    if (limited) return limited;

    const body = await readBody(c);

    const cookies = await accounts.changePassword(
      person(c),
      c.req.raw.headers,
      readText(body, 'currentPassword'),
      readText(body, 'newPassword'),
    );

    sendCookies(c, cookies);

    return c.json({ success: true });
  });

  return routes;
}

function userRoutes(accounts: Accounts): Hono {
  const routes = new Hono();

  routes.get('/', async (c) =>
    c.json({ users: (await accounts.list()).map((account) => describeAccount(account)) }),
  );

  routes.post('/', async (c) => {
    const body = await readBody(c);
    const role = readRole(body.role);
    const name = readName(body);

    if (role === 'app') {
      return c.json({ user: describeAccount(await accounts.createApp(name, allowed(c))) }, 201);
    }

    const email = readText(body, 'email').trim();

    if (!isEmail(email)) throw invalid('"email" must be an email address');

    const { account, temporaryPassword } = await accounts.createPerson(
      { name, email, role, canWrite: readFlag(body, 'canWrite') ?? false },
      allowed(c),
    );

    return c.json({ user: describeAccount(account), temporaryPassword }, 201);
  });

  routes.patch('/:id', async (c) => {
    const body = await readBody(c);
    const changes: AccountChanges = {};
    const canWrite = readFlag(body, 'canWrite');
    const blocked = readFlag(body, 'blocked');

    if (body.role !== undefined) changes.role = readRole(body.role);

    if (canWrite !== undefined) changes.canWrite = canWrite;

    if (blocked !== undefined) changes.blocked = blocked;

    if (Object.keys(changes).length === 0) {
      throw invalid('Send at least one of "role", "canWrite" and "blocked"');
    }

    const account = await accounts.update(c.req.param('id'), changes, allowed(c));

    return c.json({ user: describeAccount(account) });
  });

  routes.delete('/:id', async (c) => {
    await accounts.remove(c.req.param('id'), allowed(c));

    return c.json({ success: true });
  });

  routes.post('/:id/password', async (c) =>
    c.json({ temporaryPassword: await accounts.resetPassword(c.req.param('id'), allowed(c)) }),
  );

  return routes;
}

/** Whose key it will be: the person's own or, for an admin, an app's. */
async function keyOwner(accounts: Accounts, me: Account, body: JsonObject): Promise<Account> {
  if (body.ownerId === undefined || body.ownerId === me.id) return me;

  const owner = me.role === 'admin' ? await accounts.find(readText(body, 'ownerId')) : null;

  if (owner?.role !== 'app') {
    throw new AccountError(403, 'NOT_YOUR_KEY', 'You can only create your own keys');
  }

  return owner;
}

function readPermissions(body: JsonObject, owner: Account): KeyPermission[] {
  const asked = body.permissions ?? (owner.role === 'app' ? ['write'] : undefined);

  if (
    !Array.isArray(asked) ||
    asked.length === 0 ||
    !asked.every((p): p is KeyPermission => p === 'read' || p === 'write')
  ) {
    throw invalid('"permissions" must have "read", "write" or both');
  }

  const granted = keyPermissions(owner.role, owner.canWrite, asked);

  if (asked.some((permission) => !granted.includes(permission))) {
    throw new AccountError(
      403,
      'PERMISSION_REQUIRED',
      'A key cannot do more than its owner is allowed to',
    );
  }

  return granted;
}

function readLifetime(body: JsonObject, owner: Account): number | null {
  const days = body.expiresInDays;

  if (days === undefined) return owner.role === 'app' ? null : PERSON_KEY_DAYS;

  if (days === null) return null;

  if (!isNumber(days) || !isKeyLifetime(days)) {
    throw invalid('"expiresInDays" must be a number of days up to 3650, or null');
  }

  return days;
}

function keyRoutes(accounts: Accounts): Hono {
  const routes = new Hono();

  const describeKey = (key: KeyInfo, owner: Account | undefined) => ({
    ...key,
    owner: owner ? { id: owner.id, name: owner.name, role: owner.role } : null,
  });

  routes.get('/', async (c) => {
    const me = person(c);

    if (me.role !== 'admin') {
      return c.json({ keys: (await accounts.listKeys(me.id)).map((key) => describeKey(key, me)) });
    }

    const owners = new Map((await accounts.list()).map((account) => [account.id, account]));
    const keys = await accounts.listKeys();

    return c.json({ keys: keys.map((key) => describeKey(key, owners.get(key.ownerId))) });
  });

  routes.post('/', async (c) => {
    const body = await readBody(c);
    const owner = await keyOwner(accounts, person(c), body);

    const { key, info } = await accounts.createKey(
      {
        ownerId: owner.id,
        name: readName(body),
        permissions: readPermissions(body, owner),
        expiresInDays: readLifetime(body, owner),
      },
      allowed(c),
    );

    return c.json({ key, details: describeKey(info, owner) }, 201);
  });

  routes.delete('/:id', async (c) => {
    const me = person(c);

    const ownerId = me.role === 'admin' ? undefined : me.id;

    await accounts.revokeKey(c.req.param('id'), ownerId, allowed(c));

    return c.json({ success: true });
  });

  return routes;
}

/** The account routes of users mode. */
export function accountRoutes(accounts: Accounts): Hono {
  const routes = new Hono();

  for (const path of ['/api/auth/*', '/api/users/*', '/api/keys/*']) {
    routes.use(path, limitBody(MAX_BODY_BYTES));
    routes.use(path, async (c, next) => {
      // Answers carry passwords, keys and personal data.
      c.header('Cache-Control', 'no-store');
      await next();
    });
  }

  routes.route('/api/auth', authRoutes(accounts));
  routes.route('/api/users', userRoutes(accounts));
  routes.route('/api/keys', keyRoutes(accounts));

  routes.onError((error, c) => {
    if (!(error instanceof AccountError)) throw error;

    const { status, code, message } = error;

    return c.json({ error: message, code, message }, status);
  });

  return routes;
}
