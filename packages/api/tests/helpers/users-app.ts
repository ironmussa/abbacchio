import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { Hono } from 'hono';

import { openAccess, type Access } from '../../src/access/index.js';
import type { UsersSettings } from '../../src/access/settings.js';
import { createAppWithAccess } from './test-app.js';

export const ORIGIN = 'https://logs.example.com';

export const SERVER_KEY = 'server-key-of-the-tests';

export const ADMIN = { email: 'admin@example.com', password: 'first-admin-password' };

export function usersSettings(overrides: Partial<UsersSettings> = {}): UsersSettings {
  return {
    secret: 'a-secret-of-the-tests-with-32-characters',
    publicUrl: ORIGIN,
    allowLoopback: false,
    databasePath: join(mkdtempSync(join(tmpdir(), 'abbacchio-auth-')), 'auth.db'),
    admin: ADMIN,
    resetAdmin: false,
    ...overrides,
  };
}

interface RequestOptions {
  body?: unknown;
  /** Instead of `body`: JSON that arrives little by little. */
  stream?: ReadableStream;
  origin?: string | null;
  headers?: Record<string, string>;
  address?: string;
}

let nextAddress = 1;

/** A browser: keeps its cookies and has its own address. */
export class Browser {
  private cookies = new Map<string, string>();
  readonly address = `10.0.${nextAddress >> 8}.${nextAddress++ & 255}`;

  constructor(private readonly app: Hono) {}

  async request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const headers = new Headers(options.headers);

    if (this.cookies.size > 0) {
      headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    }

    const origin = options.origin === undefined ? ORIGIN : options.origin;

    if (origin && method !== 'GET') headers.set('Origin', origin);

    if (options.body !== undefined) headers.set('Content-Type', 'application/json');

    const address = options.address ?? this.address;

    const response = await this.app.request(
      path,
      {
        method,
        headers,
        body:
          options.stream ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
      },
      // What Bun.serve gives the app.
      { requestIP: () => ({ address, family: 'IPv4', port: 1 }) },
    );

    for (const cookie of response.headers.getSetCookie()) {
      const [name, value] = cookie.split(';')[0].split('=', 2);

      if (value) this.cookies.set(name, value);
      else this.cookies.delete(name);
    }

    return response;
  }

  signIn(email: string, password: string): Promise<Response> {
    return this.request('POST', '/api/auth/sign-in', { body: { email, password } });
  }

  changePassword(currentPassword: string, newPassword: string): Promise<Response> {
    return this.request('POST', '/api/auth/password', { body: { currentPassword, newPassword } });
  }

  /** Signs in with a temporary password and replaces it. */
  async start(email: string, temporary: string, password = `${email}-password`): Promise<this> {
    await this.signIn(email, temporary);
    const changed = await this.changePassword(temporary, password);

    if (!changed.ok) throw new Error(`could not start ${email}: ${await changed.text()}`);

    return this;
  }
}

interface TestPerson {
  id: string;
  email: string;
  browser: Browser;
}

export class UsersApp {
  private constructor(
    readonly access: Extract<Access, { mode: 'users' }>,
    readonly app: Hono,
    readonly settings: UsersSettings,
    readonly admin: Browser,
  ) {}

  static async open(settings = usersSettings()): Promise<UsersApp> {
    const access = await openAccess({ mode: 'users', apiKey: SERVER_KEY, users: settings });

    if (access.mode !== 'users') throw new Error('not in users mode');

    const app = createAppWithAccess(access);
    const admin = await new Browser(app).start(ADMIN.email, ADMIN.password);

    return new UsersApp(access, app, settings, admin);
  }

  browser(): Browser {
    return new Browser(this.app);
  }

  async addPerson(name: string, options: { role?: string; canWrite?: boolean } = {}) {
    const email = `${name}@example.com`;

    const response = await this.admin.request('POST', '/api/users', {
      body: { name, email, role: 'reader', ...options },
    });

    const { user, temporaryPassword } = await response.json();
    const browser = await this.browser().start(email, temporaryPassword);

    return { id: user.id, email, browser } satisfies TestPerson;
  }

  async addApp(name: string): Promise<{ id: string; key: string }> {
    const created = await this.admin.request('POST', '/api/users', { body: { name, role: 'app' } });
    const { user } = await created.json();

    return { id: user.id, key: (await this.addKey(this.admin, { ownerId: user.id })).key };
  }

  async addKey(browser: Browser, body: Record<string, unknown> = {}) {
    const response = await browser.request('POST', '/api/keys', { body: { name: 'key', ...body } });

    if (!response.ok) throw new Error(`no key: ${await response.text()}`);

    const { key, details } = await response.json();

    return { key: String(key), id: String(details.id), details };
  }

  /** A request that only carries a key. */
  withKey(key: string, method: string, path: string, body?: unknown): Promise<Response> {
    return new Browser(this.app).request(method, path, {
      body,
      origin: null,
      headers: { 'X-API-KEY': key },
    });
  }
}

export const LOG = { level: 30, msg: 'hello' };

export const OTLP_LOGS = {
  resourceLogs: [
    { scopeLogs: [{ logRecords: [{ severityNumber: 9, body: { stringValue: 'otlp' } }] }] },
  ],
};
