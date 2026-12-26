/**
 * People, apps and their API keys, in `auth.db`. Better Auth keeps the
 * passwords, sessions and key hashes; its HTTP routes are not exposed, because
 * they would let a person skip the rules of this file.
 *
 * Imported only in users mode, so other servers do not load the library.
 */
import { Database } from 'bun:sqlite';
import { randomBytes } from 'crypto';
import { chmodSync, mkdirSync } from 'fs';
import { dirname } from 'path';

import { apiKey } from '@better-auth/api-key';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { getMigrations } from 'better-auth/db/migration';

import type { KeyPermission, Role } from './permissions.js';
import { MIN_PASSWORD_LENGTH, SettingsError, type UsersSettings } from './settings.js';

const DAY_SECONDS = 86_400;
const MAX_KEY_DAYS = 3650;

/** `.invalid` never receives mail (RFC 2606). The library requires an address. */
const APP_EMAIL_DOMAIN = 'apps.invalid';

export interface Account {
  id: string;
  name: string;
  email: string;
  role: Role;
  canWrite: boolean;
  blocked: boolean;
  mustChangePassword: boolean;
  createdAt: Date;
}

export interface KeyInfo {
  id: string;
  name: string | null;
  /** First characters, to recognize it. */
  start: string | null;
  ownerId: string;
  permissions: string[];
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
}

export interface NewKey {
  ownerId: string;
  name: string;
  permissions: KeyPermission[];
  /** Null: it does not expire. */
  expiresInDays: number | null;
}

export interface AccountChanges {
  role?: Role;
  canWrite?: boolean;
  blocked?: boolean;
}

/** Whether who asked for a change may still make it. */
export type Allowed = () => Promise<boolean>;

/** A refusal with the HTTP status and code its route answers with. */
export class AccountError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Row of the `user` table, as the library returns it. */
interface UserRow {
  id: string;
  name: string;
  email: string;
  role?: string | null;
  canWrite?: boolean | null;
  blocked?: boolean | null;
  mustChangePassword?: boolean | null;
  createdAt: Date;
}

/** Row of the `apikey` table. */
interface KeyRow {
  id: string;
  name: string | null;
  start: string | null;
  referenceId: string;
  permissions?: string | { [resource: string]: string[] } | null;
  createdAt: Date;
  expiresAt: Date | null;
  lastRequest: Date | null;
}

const RESOURCE = 'telemetry';

function toRole(role: string | null | undefined): Role {
  // An unknown role gets the least: an app without keys can do nothing.
  return role === 'admin' || role === 'reader' ? role : 'app';
}

function toAccount(row: UserRow): Account {
  const role = toRole(row.role);

  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role,
    canWrite: role !== 'reader' || row.canWrite === true,
    blocked: row.blocked === true,
    mustChangePassword: row.mustChangePassword === true,
    createdAt: new Date(row.createdAt),
  };
}

function grantedPermissions(stored: KeyRow['permissions']): string[] {
  if (!stored) return [];

  // SAFETY: the column holds what createKey wrote, `{ telemetry: [...] }`.
  const granted = (stored instanceof Object ? stored : JSON.parse(stored)) as {
    [resource: string]: string[] | undefined;
  };

  return granted[RESOURCE] ?? [];
}

function toKeyInfo(row: KeyRow): KeyInfo {
  return {
    id: row.id,
    name: row.name,
    start: row.start,
    ownerId: row.referenceId,
    permissions: grantedPermissions(row.permissions),
    createdAt: new Date(row.createdAt),
    expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
    lastUsedAt: row.lastRequest ? new Date(row.lastRequest) : null,
  };
}

function createAuth(database: Database, settings: UsersSettings) {
  const field = (defaultValue: boolean) =>
    ({ type: 'boolean', required: true, defaultValue, input: false }) as const;

  return betterAuth({
    database,
    secret: settings.secret,
    baseURL: settings.publicUrl,
    basePath: '/api/auth',
    telemetry: { enabled: false },
    logger: {
      level: 'error',
      log: (_level, message, ...details) => {
        // A wrong key or password is an answer, not a problem of the server.
        if (!details.some((detail) => detail instanceof APIError)) {
          console.error(`[Accounts] ${message}`, ...details);
        }
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
    },
    user: {
      additionalFields: {
        role: { type: 'string', required: true, defaultValue: 'reader', input: false },
        canWrite: field(false),
        blocked: field(false),
        mustChangePassword: field(false),
      },
    },
    // auth-routes.ts limits sign-ins with the server's own client address.
    rateLimit: { enabled: false },
    advanced: {
      cookiePrefix: 'abbacchio',
      useSecureCookies: settings.publicUrl.startsWith('https://'),
      ipAddress: { disableIpTracking: true },
    },
    plugins: [
      apiKey({
        defaultPrefix: 'abb_',
        requireName: true,
        maximumNameLength: 64,
        startingCharactersConfig: { shouldStore: true, charactersLength: 9 },
        keyExpiration: { defaultExpiresIn: null, minExpiresIn: 0, maxExpiresIn: MAX_KEY_DAYS },
        // The server's documented rate limit is the only one.
        rateLimit: { enabled: false },
      }),
    ],
  });
}

type Auth = ReturnType<typeof createAuth>;

type AuthContext = Awaited<Auth['$context']>;

export class Accounts {
  /** Changes run one at a time, so two admins cannot demote each other at once. */
  private queue: Promise<void> = Promise.resolve();
  private listeners: (() => void)[] = [];

  private constructor(
    private readonly db: Database,
    private readonly auth: Auth,
    private readonly context: AuthContext,
  ) {}

  /** Opens `auth.db`, creates or updates its tables, and makes sure there is an admin. */
  static async open(settings: UsersSettings): Promise<Accounts> {
    mkdirSync(dirname(settings.databasePath), { recursive: true });

    const db = new Database(settings.databasePath, { create: true });

    try {
      chmodSync(settings.databasePath, 0o600);
      db.run('PRAGMA journal_mode = WAL');
      // A lost revocation is worse than a lost log: the telemetry store uses OFF.
      db.run('PRAGMA synchronous = NORMAL');
      db.run('PRAGMA busy_timeout = 5000');

      const auth = createAuth(db, settings);

      await (await getMigrations(auth.options)).runMigrations();

      const accounts = new Accounts(db, auth, await auth.$context);

      await accounts.ensureAdmin(settings);

      return accounts;
    } catch (error) {
      db.close();

      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /** Called after every change that can take access away. */
  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Runs `work` when the changes before it have finished. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);

    this.queue = result.then(
      () => {},
      () => {},
    );

    return result;
  }

  /**
   * `allowed` is asked when the turn comes: a body can arrive long after its
   * request was let in, and the changes before it may have blocked who sent it.
   */
  private change<T>(allowed: Allowed, work: () => Promise<T>): Promise<T> {
    return this.inTurn(async () => {
      if (!(await allowed())) throw accessLost();

      try {
        return await work();
      } finally {
        for (const listener of this.listeners) listener();
      }
    });
  }

  // --- Sessions ---------------------------------------------------------

  /** Cookies of a new session. The same refusal whether or not the account exists. */
  async signIn(email: string, password: string): Promise<Headers> {
    const refused = new AccountError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');

    try {
      const { headers, response } = await this.auth.api.signInEmail({
        body: { email, password },
        returnHeaders: true,
      });

      // Only someone with the right password gets here, so it can be said.
      if ((await this.find(response.user.id))?.blocked !== false) {
        await this.context.internalAdapter.deleteUserSessions(response.user.id);

        throw new AccountError(403, 'ACCOUNT_BLOCKED', 'This account is blocked');
      }

      // A change of password running now may have missed this session. After its
      // turn, either it closed the session or the password no longer matches.
      if (!(await this.inTurn(() => this.hasPassword(response.user.id, password)))) {
        await this.context.internalAdapter.deleteSession(response.token);

        throw refused;
      }

      return headers;
    } catch (error) {
      if (error instanceof APIError) throw refused;

      throw error;
    }
  }

  private async hasPassword(id: string, password: string): Promise<boolean> {
    const hash = (await this.context.internalAdapter.findCredentialAccount(id))?.password;

    return hash ? this.context.password.verify({ hash, password }) : false;
  }

  async signOut(headers: Headers): Promise<Headers> {
    return (await this.auth.api.signOut({ headers, returnHeaders: true })).headers;
  }

  /**
   * The person of a session cookie, or null. `refresh` also extends the session;
   * the returned cookies must then reach the browser.
   */
  async session(headers: Headers, refresh = false) {
    const { headers: cookies, response } = await this.auth.api.getSession({
      headers,
      query: { disableRefresh: !refresh },
      returnHeaders: true,
    });

    const account = response ? toAccount(response.user) : null;

    return account && !account.blocked && account.role !== 'app' ? { account, cookies } : null;
  }

  /** Changes the person's own password and closes their other sessions. */
  async changePassword(
    account: Account,
    headers: Headers,
    currentPassword: string,
    newPassword: string,
  ): Promise<Headers> {
    checkPassword(newPassword);

    if (currentPassword === newPassword) {
      throw new AccountError(400, 'SAME_PASSWORD', 'The new password must be different');
    }

    // The library checks the session itself.
    const allowed = async () => true;

    return this.change(allowed, async () => {
      try {
        const { headers: cookies } = await this.auth.api.changePassword({
          body: { currentPassword, newPassword, revokeOtherSessions: true },
          headers,
          returnHeaders: true,
        });

        await this.context.internalAdapter.updateUser(account.id, { mustChangePassword: false });

        return cookies;
      } catch (error) {
        if (error instanceof APIError) {
          throw new AccountError(400, 'INVALID_PASSWORD', 'The current password is wrong');
        }

        throw error;
      }
    });
  }

  // --- People and apps --------------------------------------------------

  async find(id: string): Promise<Account | null> {
    const row = await this.context.internalAdapter.findUserById(id);

    return row ? toAccount(row) : null;
  }

  async list(): Promise<Account[]> {
    const rows = await this.context.adapter.findMany<UserRow>({
      model: 'user',
      sortBy: { field: 'createdAt', direction: 'asc' },
      limit: 10_000,
    });

    return rows.map(toAccount);
  }

  createPerson(
    person: { name: string; email: string; role: Role; canWrite: boolean },
    allowed: Allowed,
  ) {
    return this.change(allowed, async () => {
      const password = temporaryPassword();
      const account = await this.insertPerson(person, password);

      return { account, temporaryPassword: password };
    });
  }

  createApp(name: string, allowed: Allowed): Promise<Account> {
    return this.change(allowed, async () =>
      toAccount(
        await this.context.internalAdapter.createUser(
          {
            name,
            email: `${randomBytes(12).toString('hex')}@${APP_EMAIL_DOMAIN}`,
            emailVerified: false,
            role: 'app',
            canWrite: true,
          },
          { method: 'admin' },
        ),
      ),
    );
  }

  update(id: string, changes: AccountChanges, allowed: Allowed): Promise<Account> {
    return this.change(allowed, async () => {
      const account = await this.require(id);

      if (changes.role && (account.role === 'app') !== (changes.role === 'app')) {
        throw new AccountError(
          400,
          'INVALID_ROLE',
          'A person cannot become an app, or the reverse',
        );
      }

      const demoted = changes.role !== undefined && changes.role !== 'admin';

      if (demoted || changes.blocked) await this.keepAnAdmin(account);

      await this.context.internalAdapter.updateUser(id, changes);

      if (changes.blocked) await this.context.internalAdapter.deleteUserSessions(id);

      return this.require(id);
    });
  }

  /** Sets a temporary password and closes the person's sessions. */
  resetPassword(id: string, allowed: Allowed): Promise<string> {
    return this.change(allowed, async () => {
      const account = await this.require(id);

      if (account.role === 'app') {
        throw new AccountError(400, 'APP_HAS_NO_PASSWORD', 'Apps do not sign in');
      }

      const password = temporaryPassword();

      await this.setTemporaryPassword(id, password);

      return password;
    });
  }

  remove(id: string, allowed: Allowed): Promise<void> {
    return this.change(allowed, async () => {
      await this.keepAnAdmin(await this.require(id));
      // Keys first: without their owner they would already be refused.
      await this.context.adapter.deleteMany({
        model: 'apikey',
        where: [{ field: 'referenceId', value: id }],
      });
      await this.context.internalAdapter.deleteUser(id);
    });
  }

  private async require(id: string): Promise<Account> {
    const account = await this.find(id);

    if (!account) throw new AccountError(404, 'NOT_FOUND', 'There is no such account');

    return account;
  }

  /** Refuses a change that would leave no admin who can sign in. */
  private async keepAnAdmin(changed: Account): Promise<void> {
    if (changed.role !== 'admin' || changed.blocked) return;

    const others = (await this.list()).some(
      (account) => account.role === 'admin' && !account.blocked && account.id !== changed.id,
    );

    if (!others) throw new AccountError(409, 'LAST_ADMIN', 'There must be at least one admin');
  }

  private async insertPerson(
    person: { name: string; email: string; role: Role; canWrite: boolean },
    password: string,
  ): Promise<Account> {
    const { internalAdapter } = this.context;
    const email = person.email.trim().toLowerCase();

    if (await internalAdapter.findUserByEmail(email)) {
      throw new AccountError(409, 'EMAIL_IN_USE', 'There is already an account with this email');
    }

    const hash = await this.context.password.hash(password);

    const user = await internalAdapter.createUser(
      { ...person, email, emailVerified: true, mustChangePassword: true },
      { method: 'admin' },
    );

    await internalAdapter.linkAccount({
      userId: user.id,
      providerId: 'credential',
      accountId: user.id,
      password: hash,
    });

    return toAccount(user);
  }

  private async setTemporaryPassword(id: string, password: string): Promise<void> {
    const { internalAdapter } = this.context;
    const hash = await this.context.password.hash(password);

    if (await internalAdapter.findCredentialAccount(id)) {
      await internalAdapter.updatePassword(id, hash);
    } else {
      await internalAdapter.linkAccount({
        userId: id,
        providerId: 'credential',
        accountId: id,
        password: hash,
      });
    }

    await internalAdapter.updateUser(id, { mustChangePassword: true });
    await internalAdapter.deleteUserSessions(id);
  }

  private async ensureAdmin({ admin, resetAdmin }: UsersSettings): Promise<void> {
    const active = (await this.list()).some((a) => a.role === 'admin' && !a.blocked);

    if (active && !resetAdmin) return;

    if (!admin) {
      throw new SettingsError(
        resetAdmin
          ? 'ABBACCHIO_ADMIN_RESET=true needs ABBACCHIO_ADMIN_EMAIL and ABBACCHIO_ADMIN_PASSWORD'
          : 'There is no admin yet: set ABBACCHIO_ADMIN_EMAIL and ABBACCHIO_ADMIN_PASSWORD to create the first one',
      );
    }

    if (admin.password.length < MIN_PASSWORD_LENGTH) {
      throw new SettingsError(
        `ABBACCHIO_ADMIN_PASSWORD must have at least ${MIN_PASSWORD_LENGTH} characters`,
      );
    }

    if (!isEmail(admin.email)) {
      throw new SettingsError('ABBACCHIO_ADMIN_EMAIL must be an email address');
    }

    const existing = await this.context.internalAdapter.findUserByEmail(admin.email);

    if (!existing) {
      await this.insertPerson(
        { name: admin.email.split('@')[0], email: admin.email, role: 'admin', canWrite: true },
        admin.password,
      );

      return;
    }

    await this.context.internalAdapter.updateUser(existing.user.id, {
      role: 'admin',
      blocked: false,
    });
    await this.setTemporaryPassword(existing.user.id, admin.password);
  }

  // --- API keys ---------------------------------------------------------

  /** The key and its details. It cannot be read again: only its hash is stored. */
  createKey(key: NewKey, allowed: Allowed): Promise<{ key: string; info: KeyInfo }> {
    return this.change(allowed, async () => {
      const created = await this.auth.api.createApiKey({
        body: {
          userId: key.ownerId,
          name: key.name,
          permissions: { [RESOURCE]: key.permissions },
          expiresIn: key.expiresInDays === null ? null : key.expiresInDays * DAY_SECONDS,
        },
      });

      return { key: created.key, info: toKeyInfo(created) };
    });
  }

  /** Every key, or those of one owner. */
  async listKeys(ownerId?: string): Promise<KeyInfo[]> {
    const rows = await this.context.adapter.findMany<KeyRow>({
      model: 'apikey',
      where: ownerId === undefined ? undefined : [{ field: 'referenceId', value: ownerId }],
      sortBy: { field: 'createdAt', direction: 'desc' },
      limit: 10_000,
    });

    return rows.map(toKeyInfo);
  }

  /** Revokes a key; with an `ownerId`, only when it belongs to that owner. */
  revokeKey(id: string, ownerId: string | undefined, allowed: Allowed): Promise<void> {
    return this.change(allowed, async () => {
      const key = (await this.listKeys(ownerId)).find((k) => k.id === id);

      if (!key) throw new AccountError(404, 'NOT_FOUND', 'There is no such key');

      await this.context.adapter.delete({ model: 'apikey', where: [{ field: 'id', value: id }] });
    });
  }

  /** The key's details and owner, or null when the key is not valid. */
  async verifyKey(key: string): Promise<{ info: KeyInfo; owner: Account } | null> {
    const { valid, key: row } = await this.auth.api.verifyApiKey({ body: { key } });

    if (!valid || !row) return null;

    const info = toKeyInfo(row);
    const owner = await this.find(info.ownerId);

    // The library accepts the keys of a blocked person.
    return owner && !owner.blocked ? { info, owner } : null;
  }
}

export const accessLost = () =>
  new AccountError(401, 'UNAUTHORIZED', 'You no longer have access to do this');

export function isEmail(value: string): boolean {
  return (
    value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && !value.endsWith('.invalid')
  );
}

export function isKeyLifetime(days: number): boolean {
  return Number.isInteger(days) && days >= 1 && days <= MAX_KEY_DAYS;
}

function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH || password.length > 128) {
    throw new AccountError(
      400,
      'PASSWORD_LENGTH',
      `The password must have between ${MIN_PASSWORD_LENGTH} and 128 characters`,
    );
  }
}

/** 120 random bits, easy to copy. */
function temporaryPassword(): string {
  return randomBytes(15).toString('base64url');
}
