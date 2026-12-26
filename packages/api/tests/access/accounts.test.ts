import { afterEach, describe, expect, it, jest } from 'bun:test';
import { existsSync, statSync } from 'fs';

import { openAccess } from '../../src/access/index.js';
import type { UsersSettings } from '../../src/access/settings.js';
import { openStore, resetStore } from '../../src/storage/index.js';
import { createAppWithAccess, createTestApp } from '../helpers/test-app.js';
import { ADMIN, Browser, SERVER_KEY, UsersApp, usersSettings } from '../helpers/users-app.js';

const NEW_PASSWORD = `${ADMIN.email}-password`;

/** Starts a server on these accounts, as a restart would. */
async function start(settings: UsersSettings) {
  const access = await openAccess({ mode: 'users', users: settings });

  if (access.mode !== 'users') throw new Error('not in users mode');

  return { access, app: createAppWithAccess(access) };
}

describe('the accounts file', () => {
  it('is created for its owner only, and not without users mode', async () => {
    const settings = usersSettings();

    await openAccess({ mode: 'key', apiKey: 'k' });
    expect(existsSync(settings.databasePath)).toBe(false);

    const { access } = await start(settings);

    expect(statSync(settings.databasePath).mode & 0o777).toBe(0o600);
    access.close();
  });

  it('keeps people and keys after a restart with another storage engine', async () => {
    const settings = usersSettings();
    const before = await UsersApp.open(settings);
    const { key } = await before.addKey(before.admin, { permissions: ['read'] });

    before.access.close();

    try {
      process.env.ABBACCHIO_STORAGE = 'duckdb-parquet';
      process.env.ABBACCHIO_DATA_DIR = `${settings.databasePath}-data`;
      await resetStore();
      await openStore();

      const { access, app } = await start({ ...settings, admin: undefined });

      expect((await app.request('/api/logs', { headers: { 'X-API-KEY': key } })).status).toBe(200);
      expect((await new Browser(app).signIn(ADMIN.email, NEW_PASSWORD)).status).toBe(200);
      access.close();
    } finally {
      await resetStore();
      process.env.ABBACCHIO_STORAGE = 'sqlite';
      delete process.env.ABBACCHIO_DATA_DIR;
    }
  });
});

describe('the first admin', () => {
  it('needs both settings, and a usable email and password', async () => {
    await expect(start(usersSettings({ admin: undefined }))).rejects.toThrow(
      /ABBACCHIO_ADMIN_EMAIL and ABBACCHIO_ADMIN_PASSWORD/,
    );
    await expect(start(usersSettings({ admin: { ...ADMIN, password: 'short' } }))).rejects.toThrow(
      'ABBACCHIO_ADMIN_PASSWORD',
    );
    await expect(start(usersSettings({ admin: { ...ADMIN, email: 'admin' } }))).rejects.toThrow(
      'ABBACCHIO_ADMIN_EMAIL',
    );
  });

  it('keeps the password they chose when the server restarts', async () => {
    const settings = usersSettings();
    const before = await UsersApp.open(settings);

    before.access.close();

    const { access, app } = await start(settings);

    expect((await new Browser(app).signIn(ADMIN.email, ADMIN.password)).status).toBe(401);
    expect((await new Browser(app).signIn(ADMIN.email, NEW_PASSWORD)).status).toBe(200);
    access.close();
  });

  it('recovers access with the reset setting, without touching the others', async () => {
    const settings = usersSettings();
    const before = await UsersApp.open(settings);
    const reader = await before.addPerson('reader');

    before.access.close();

    const reset = { email: ADMIN.email, password: 'recovered-password' };
    const { access, app } = await start({ ...settings, admin: reset, resetAdmin: true });
    const admin = new Browser(app);

    expect((await admin.signIn(ADMIN.email, NEW_PASSWORD)).status).toBe(401);
    await admin.start(ADMIN.email, reset.password, 'yet-another-password');
    expect((await admin.request('GET', '/api/users')).status).toBe(200);
    expect((await new Browser(app).signIn(reader.email, `${reader.email}-password`)).status).toBe(
      200,
    );
    access.close();
  });

  it('makes an admin of a blocked reader with the reset setting', async () => {
    const settings = usersSettings();
    const before = await UsersApp.open(settings);
    const { id, email } = await before.addPerson('promoted');

    await before.admin.request('PATCH', `/api/users/${id}`, { body: { blocked: true } });
    before.access.close();

    const admin = { email, password: 'recovered-password' };
    const { access, app } = await start({ ...settings, admin, resetAdmin: true });
    const browser = await new Browser(app).start(email, admin.password, 'yet-another-password');

    expect((await browser.request('GET', '/api/users')).status).toBe(200);
    access.close();
  });
});

describe('the mode of the server', () => {
  it('is public, so the dashboard knows whether to ask for an account', async () => {
    const mode = async (app: ReturnType<typeof createTestApp>) =>
      (await (await app.request('/api/auth/me')).json()) as unknown;

    expect(await mode(createTestApp())).toEqual({ mode: 'open', user: null });
    expect(await mode(createTestApp({ apiKey: SERVER_KEY }))).toEqual({ mode: 'key', user: null });
  });

  it('has no account routes without users mode', async () => {
    expect((await createTestApp().request('/api/users')).status).toBe(404);
    expect((await createTestApp().request('/api/keys')).status).toBe(404);
  });
});

const realImmediate = setImmediate;

const yieldToServer = () => new Promise<void>((resolve) => void realImmediate(resolve));

describe('an open live stream', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['block', 'revoke'] as const)('closes within 30 seconds of a %s', async (how) => {
    const server = await UsersApp.open();
    const { id, browser } = await server.addPerson('watcher');
    const key = await server.addKey(browser, { permissions: ['read'] });

    jest.useFakeTimers();

    const stream =
      how === 'block'
        ? await browser.request('GET', '/api/stream')
        : await server.withKey(key.key, 'GET', '/api/stream');

    let received = '';
    let closed = false;

    const reading = (async () => {
      for await (const chunk of stream.body!) received += new TextDecoder().decode(chunk);
      closed = true;
    })();

    // Real time: only the timers of the server are simulated.
    const until = async (done: () => boolean) => {
      const deadline = Bun.nanoseconds() + 3e9;

      while (!done() && Bun.nanoseconds() < deadline) await yieldToServer();
    };

    await until(() => received.includes('connected'));
    jest.advanceTimersByTime(15_000);
    await until(() => received.includes('event: ping'));
    expect(received).toContain('event: ping');
    expect(closed).toBe(false);

    if (how === 'block') {
      await server.admin.request('PATCH', `/api/users/${id}`, { body: { blocked: true } });
    } else {
      await browser.request('DELETE', `/api/keys/${key.id}`);
    }

    jest.advanceTimersByTime(15_000);
    await until(() => closed);
    expect(closed).toBe(true);
    await reading;
    server.access.close();
  });
});
