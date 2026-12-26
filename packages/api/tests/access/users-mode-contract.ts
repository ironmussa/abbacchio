import { afterAll, beforeAll, describe, expect, it, setSystemTime } from 'bun:test';
import { readFileSync } from 'fs';

import { ROUTE_ACCESS, type RouteAccess } from '../../src/access/permissions.js';
import type { Engine } from '../../src/storage/index.js';
import { useEngine } from '../helpers/engine.js';
import {
  ADMIN,
  type Browser,
  LOG,
  ORIGIN,
  OTLP_LOGS,
  SERVER_KEY,
  UsersApp,
} from '../helpers/users-app.js';

const DAY = 86_400_000;

/** Everything people, apps and keys may do; the same on every storage engine. */
export function describeUsersMode(engine: Engine): void {
  describe(`users mode on ${engine}`, () => {
    let server: UsersApp;

    useEngine(engine);

    beforeAll(async () => {
      server = await UsersApp.open();
    });

    afterAll(() => {
      setSystemTime();
      server.access.close();
    });

    const storedLogs = async () =>
      (await (await server.admin.request('GET', '/api/logs')).json()).logs.length;

    describe('signing in', () => {
      it('opens every read route, including the live stream', async () => {
        const me = await (await server.admin.request('GET', '/api/auth/me')).json();

        expect(me).toMatchObject({
          mode: 'users',
          user: { email: ADMIN.email, role: 'admin', permissions: ['read', 'write', 'delete'] },
        });
        expect((await server.admin.request('GET', '/api/logs')).status).toBe(200);

        const stream = await server.admin.request('GET', '/api/stream');

        expect(stream.status).toBe(200);
        await stream.body?.cancel();
      });

      it('sets a cookie that scripts cannot read, only over HTTPS', async () => {
        const { email } = await server.addPerson('cookie');
        const response = await server.browser().signIn(email, `${email}-password`);
        const [cookie] = response.headers.getSetCookie();

        expect(response.status).toBe(200);
        expect(cookie).toContain('HttpOnly');
        expect(cookie).toContain('Secure');
        expect(cookie).toContain('SameSite=Lax');
        expect(await response.json()).toEqual({ success: true });
      });

      it('answers the same for an unknown email, a wrong password and an app', async () => {
        await server.addApp('sign-in-app');

        const answers = await Promise.all(
          [
            ['nobody@example.com', 'some-password'],
            [ADMIN.email, 'wrong-password'],
            ['not an email', 'some-password'],
            [ADMIN.email, 'x'.repeat(500)],
          ].map(async ([email, password]) => {
            const response = await server.browser().signIn(email, password);

            return { status: response.status, body: await response.text() };
          }),
        );

        expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
        expect(answers[0].status).toBe(401);
      });

      it('has no public sign-up, nor the routes of the library', async () => {
        for (const path of [
          '/api/auth/sign-up/email',
          '/api/auth/sign-in/email',
          '/api/auth/get-session',
          '/api/auth/api-key/create',
          '/api/auth/admin/create-user',
        ]) {
          const body = { email: 'new@example.com', password: 'a-long-password', name: 'New' };

          expect((await server.browser().request('POST', path, { body })).status).toBe(401);
          expect((await server.admin.request('POST', path, { body })).status).toBe(403);
        }

        expect((await server.browser().signIn('new@example.com', 'a-long-password')).status).toBe(
          401,
        );
      });

      it('refuses the eleventh attempt of an address, whatever its headers say', async () => {
        const guesser = server.browser();

        const attempt = (i: number) =>
          guesser.request('POST', '/api/auth/sign-in', {
            body: {},
            headers: { 'X-Forwarded-For': `1.2.3.${i}`, 'X-Real-IP': `1.2.3.${i}` },
          });

        for (let i = 0; i < 10; i++) expect((await attempt(i)).status).toBe(400);

        expect((await attempt(10)).status).toBe(429);
        expect((await server.browser().signIn('nobody@example.com', 'x')).status).toBe(401);
      });

      it('signs out', async () => {
        const { browser } = await server.addPerson('leaver');

        expect((await browser.request('POST', '/api/auth/sign-out')).status).toBe(200);
        expect((await browser.request('GET', '/api/logs')).status).toBe(401);
      });

      it('ends after a week without use', async () => {
        const { browser } = await server.addPerson('idle');

        setSystemTime(Date.now() + 8 * DAY);

        try {
          expect((await browser.request('GET', '/api/logs')).status).toBe(401);
        } finally {
          setSystemTime();
        }
      });
    });

    describe('temporary passwords', () => {
      it('allow nothing but changing them', async () => {
        const created = await server.admin.request('POST', '/api/users', {
          body: { name: 'New', email: 'temporary@example.com', role: 'admin' },
        });

        const { temporaryPassword } = await created.json();
        const browser = server.browser();

        expect((await browser.signIn('temporary@example.com', temporaryPassword)).status).toBe(200);

        for (const path of ['/api/logs', '/api/users', '/api/keys']) {
          const refused = await browser.request('GET', path);

          expect(refused.status).toBe(403);
          expect((await refused.json()).code).toBe('PASSWORD_CHANGE_REQUIRED');
        }

        const other = server.browser();

        await other.signIn('temporary@example.com', temporaryPassword);

        expect((await browser.changePassword(temporaryPassword, 'short')).status).toBe(400);
        expect((await browser.changePassword(temporaryPassword, temporaryPassword)).status).toBe(
          400,
        );
        expect((await browser.changePassword('wrong', 'a-new-long-password')).status).toBe(400);
        expect(
          (await browser.changePassword(temporaryPassword, 'a-new-long-password')).status,
        ).toBe(200);
        expect((await browser.request('GET', '/api/logs')).status).toBe(200);
        expect((await other.request('GET', '/api/logs')).status).toBe(401);
      });
    });

    describe('roles', () => {
      it('match the table for every route', async () => {
        const reader = await server.addPerson('role-reader');
        const writer = await server.addPerson('role-writer', { canWrite: true });
        const app = await server.addApp('role-app');
        const adminKey = await server.addKey(server.admin, { permissions: ['read', 'write'] });
        const both = ['read', 'write'];

        const who: [string, (method: string, path: string) => Promise<Response>, RouteAccess[]][] =
          [
            ['nobody', (m, p) => server.browser().request(m, p), []],
            [
              'reader',
              (m, p) => reader.browser.request(m, p),
              ['read', 'session', 'password-change'],
            ],
            [
              'writing reader',
              (m, p) => writer.browser.request(m, p),
              ['read', 'write', 'session', 'password-change'],
            ],
            ['app key', (m, p) => server.withKey(app.key, m, p), ['write']],
            ["admin's key", (m, p) => server.withKey(adminKey.key, m, p), both as RouteAccess[]],
            ['server key', (m, p) => server.withKey(SERVER_KEY, m, p), ['read', 'write', 'delete']],
          ];

        for (const [name, request, allowed] of who) {
          for (const [route, needed] of ROUTE_ACCESS) {
            if (route.endsWith('/sign-out')) continue;

            // Only who gets past the guard; what each route does is tested below.
            const [method, path] = route.replace(':id', 'none').split(' ');
            const response = await request(method, path);

            await response.body?.cancel();

            const expected =
              needed === 'public' || allowed.includes(needed)
                ? 'in'
                : name === 'nobody'
                  ? 401
                  : 403;

            const refused = response.status === 401 || response.status === 403;

            expect(`${name} ${route}: ${refused ? response.status : 'in'}`).toBe(
              `${name} ${route}: ${expected}`,
            );
          }
        }
      });

      it('let an admin use every route', async () => {
        for (const route of ROUTE_ACCESS.keys()) {
          if (route.includes('/sign-out') || route.includes('/password')) continue;

          const [method, path] = route.replace(':id', 'none').split(' ');
          const response = await server.admin.request(method, path);

          await response.body?.cancel();
          expect([route, response.status === 401 || response.status === 403]).toEqual([
            route,
            false,
          ]);
        }
      });

      it('keep what a reader cannot delete or send', async () => {
        const { browser } = await server.addPerson('careful');

        await server.withKey(SERVER_KEY, 'POST', '/api/logs', LOG);

        expect((await browser.request('DELETE', '/api/logs')).status).toBe(403);
        expect((await browser.request('DELETE', '/api/channels?name=x')).status).toBe(403);
        expect((await browser.request('POST', '/v1/logs', { body: OTLP_LOGS })).status).toBe(403);
        expect(await storedLogs()).toBe(1);
      });

      it('refuse an unknown route', async () => {
        expect((await server.admin.request('GET', '/api/nothing')).status).toBe(403);
      });

      it('refuse a wrong key even beside a good session', async () => {
        const response = await server.admin.request('GET', '/api/logs', {
          headers: { 'X-API-KEY': 'abb_wrong' },
        });

        expect(response.status).toBe(401);
      });
    });

    describe('other websites', () => {
      it.each(['https://evil.example', 'http://localhost:4001', 'null', null])(
        'cannot delete as a signed-in admin from %p',
        async (origin) => {
          await server.withKey(SERVER_KEY, 'POST', '/api/logs', LOG);

          const response = await server.admin.request('DELETE', '/api/logs', { origin });

          expect(response.status).toBe(403);
          expect(await storedLogs()).toBe(1);
        },
      );

      it('cannot sign someone in or out', async () => {
        const evil = { origin: 'https://evil.example', body: {} };

        for (const path of ['/api/auth/sign-in', '/api/auth/sign-out']) {
          expect((await server.admin.request('POST', path, evil)).status).toBe(403);
        }
      });

      it('allow the own page', async () => {
        const response = await server.admin.request('DELETE', '/api/logs', { origin: ORIGIN });

        expect(response.status).toBe(200);
      });
    });

    describe('someone who loses access', () => {
      /** Sends the headers now and the body when `finish` is called. */
      const hold = (browser: Browser, method: string, path: string, body: unknown) => {
        const { promise: ready, resolve: finish } = Promise.withResolvers<void>();

        const stream = new ReadableStream({
          async pull(controller) {
            await ready;
            controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
            controller.close();
          },
        });

        return { response: browser.request(method, path, { stream }), finish };
      };

      it('cannot finish a change whose body was still on its way', async () => {
        const rogue = await server.addPerson('rogue', { role: 'admin' });
        const app = await server.addApp('rogue-app');

        const held = [
          hold(rogue.browser, 'PATCH', `/api/users/${rogue.id}`, { role: 'admin', blocked: false }),
          hold(rogue.browser, 'POST', '/api/users', {
            name: 'Spare',
            email: 'spare@example.com',
            role: 'admin',
          }),
          hold(rogue.browser, 'POST', '/api/keys', { name: 'spare', ownerId: app.id }),
        ];

        await server.admin.request('PATCH', `/api/users/${rogue.id}`, {
          body: { role: 'reader', blocked: true },
        });

        for (const { finish } of held) finish();

        const answers = await Promise.all(held.map(({ response }) => response));

        expect(answers.map(({ status }) => status)).toEqual([401, 401, 401]);

        const { users } = await (await server.admin.request('GET', '/api/users')).json();
        const emails = users.map((user: { email: string }) => user.email);

        expect(emails).not.toContain('spare@example.com');
        expect(users.find((user: { id: string }) => user.id === rogue.id)).toMatchObject({
          role: 'reader',
          blocked: true,
        });
      });

      it('gets no session from the old password while it changes', async () => {
        const { email, browser } = await server.addPerson('racer');
        const old = `${email}-password`;
        const intruders = Array.from({ length: 8 }, () => server.browser());
        const changed = browser.changePassword(old, 'a-new-long-password');

        await Promise.all(
          intruders.map(async (intruder, i) => {
            await Bun.sleep(i * 15);
            await intruder.signIn(email, old);
          }),
        );
        expect((await changed).status).toBe(200);

        const reads = await Promise.all(intruders.map((i) => i.request('GET', '/api/logs')));

        expect(reads.map(({ status }) => status)).toEqual(intruders.map(() => 401));
        expect((await browser.request('GET', '/api/logs')).status).toBe(200);
      });
    });

    it('refuses a large body on the account routes', async () => {
      const body = { email: 'a@example.com', password: 'x'.repeat(20_000) };

      expect((await server.browser().request('POST', '/api/auth/sign-in', { body })).status).toBe(
        413,
      );
    });

    describe('managing people', () => {
      it('creates a person who can sign in', async () => {
        const { browser } = await server.addPerson('ana');
        const me = await (await browser.request('GET', '/api/auth/me')).json();

        expect(me.user).toMatchObject({ name: 'ana', role: 'reader', permissions: ['read'] });
      });

      it('refuses a repeated email, whatever its case', async () => {
        await server.addPerson('twice');

        const response = await server.admin.request('POST', '/api/users', {
          body: { name: 'Other', email: 'TWICE@example.com', role: 'admin' },
        });

        expect(response.status).toBe(409);

        const { users } = await (await server.admin.request('GET', '/api/users')).json();
        const [kept, ...rest] = users.filter((u: any) => u.email === 'twice@example.com');

        expect(rest).toEqual([]);
        expect(kept).toMatchObject({ name: 'twice', role: 'reader' });
      });

      it.each([
        [{ name: '', email: 'a@example.com', role: 'reader' }],
        [{ name: 'x', email: 'nope', role: 'reader' }],
        [{ name: 'x', email: 'x@apps.invalid', role: 'reader' }],
        [{ name: 'x', email: 'a@example.com', role: 'owner' }],
        [{ name: 'x', email: 'a@example.com', role: 'reader', canWrite: 'yes' }],
        [[]],
      ])('refuses %j', async (body) => {
        expect((await server.admin.request('POST', '/api/users', { body })).status).toBe(400);
      });

      it('cannot be done with a key', async () => {
        const { key } = await server.addKey(server.admin, { permissions: ['read', 'write'] });

        for (const credentials of [key, SERVER_KEY]) {
          const response = await server.withKey(credentials, 'POST', '/api/users', {
            name: 'x',
            role: 'app',
          });

          expect(response.status).toBe(403);
        }
      });

      it('resets a password and closes the sessions', async () => {
        const { id, email, browser } = await server.addPerson('forgetful');
        const { key } = await server.addKey(browser, { permissions: ['read'] });
        const reset = await server.admin.request('POST', `/api/users/${id}/password`);
        const { temporaryPassword } = await reset.json();

        expect((await browser.request('GET', '/api/logs')).status).toBe(401);
        expect((await browser.signIn(email, `${email}-password`)).status).toBe(401);
        // Until a new password is chosen, their keys wait too.
        expect((await server.withKey(key, 'GET', '/api/logs')).status).toBe(403);

        await browser.start(email, temporaryPassword, 'another-long-password');
        expect((await browser.request('GET', '/api/logs')).status).toBe(200);
        expect((await server.withKey(key, 'GET', '/api/logs')).status).toBe(200);
      });

      it('deletes a person with their sessions and keys, but not their telemetry', async () => {
        const { id, browser } = await server.addPerson('gone', { canWrite: true });
        const { key } = await server.addKey(browser, { permissions: ['write'] });

        expect((await server.withKey(key, 'POST', '/api/logs', LOG)).status).toBe(201);
        expect((await server.admin.request('DELETE', `/api/users/${id}`)).status).toBe(200);
        expect((await server.withKey(key, 'POST', '/api/logs', LOG)).status).toBe(401);
        expect((await browser.request('GET', '/api/logs')).status).toBe(401);
        expect(await storedLogs()).toBe(1);
        expect((await server.admin.request('DELETE', `/api/users/${id}`)).status).toBe(404);
      });

      it('blocks and unblocks', async () => {
        const { id, email, browser } = await server.addPerson('blocked');

        const block = (blocked: boolean) =>
          server.admin.request('PATCH', `/api/users/${id}`, { body: { blocked } });

        expect((await block(true)).status).toBe(200);
        expect((await browser.request('GET', '/api/logs')).status).toBe(401);
        expect((await browser.signIn(email, `${email}-password`)).status).toBe(403);
        expect((await browser.request('GET', '/api/logs')).status).toBe(401);
        expect((await browser.signIn(email, 'wrong')).status).toBe(401);

        await block(false);
        expect((await browser.signIn(email, `${email}-password`)).status).toBe(200);
        expect((await browser.request('GET', '/api/logs')).status).toBe(200);
      });

      it('keeps people and apps apart', async () => {
        const { id } = await server.addApp('apart');

        const promote = await server.admin.request('PATCH', `/api/users/${id}`, {
          body: { role: 'admin' },
        });

        expect(promote.status).toBe(400);
        expect((await server.admin.request('POST', `/api/users/${id}/password`)).status).toBe(400);
      });

      it('keeps an admin, even when two go at once', async () => {
        const users = async () =>
          (await (await server.admin.request('GET', '/api/users')).json()).users as any[];

        for (const user of await users()) {
          if (user.role === 'admin' && user.email !== ADMIN.email) {
            await server.admin.request('DELETE', `/api/users/${user.id}`);
          }
        }

        const [first] = (await users()).filter((user) => user.role === 'admin');
        const path = `/api/users/${first.id}`;

        for (const body of [{ role: 'reader' }, { blocked: true }]) {
          expect((await server.admin.request('PATCH', path, { body })).status).toBe(409);
        }

        expect((await server.admin.request('DELETE', path)).status).toBe(409);

        const second = await server.addPerson('second-admin', { role: 'admin' });

        const both = await Promise.all([
          server.admin.request('PATCH', path, { body: { role: 'reader' } }),
          second.browser.request('PATCH', `/api/users/${second.id}`, { body: { role: 'reader' } }),
        ]);

        expect(both.map((response) => response.status).sort()).toEqual([200, 409]);

        // Put the admin of the other tests back.
        await second.browser.request('PATCH', path, { body: { role: 'admin' } });
      });
    });

    describe('keys', () => {
      it('of a person read, do not send, and expire in 90 days', async () => {
        const { browser } = await server.addPerson('mcp');

        const { key, details } = await server.addKey(browser, {
          name: 'MCP laptop',
          permissions: ['read'],
        });

        expect(key).toStartWith('abb_');
        expect(Math.round((Date.parse(details.expiresAt) - Date.now()) / DAY)).toBe(90);
        expect((await server.withKey(key, 'GET', '/api/logs')).status).toBe(200);
        expect((await server.withKey(key, 'POST', '/api/logs', LOG)).status).toBe(403);
      });

      it('cannot do more than their owner', async () => {
        const { browser } = await server.addPerson('ambitious');

        const response = await browser.request('POST', '/api/keys', {
          body: { name: 'x', permissions: ['read', 'write'] },
        });

        expect(response.status).toBe(403);
        expect((await (await browser.request('GET', '/api/keys')).json()).keys).toEqual([]);
      });

      it('of an app send logs, metrics and traces, read nothing, and do not expire', async () => {
        const { id, key } = await server.addApp('staging');
        const { keys } = await (await server.admin.request('GET', '/api/keys')).json();
        const [stored] = keys.filter((k: any) => k.owner.id === id);

        expect(stored).toMatchObject({ expiresAt: null, permissions: ['write'] });
        expect((await server.withKey(key, 'POST', '/v1/logs', OTLP_LOGS)).ok).toBe(true);
        expect((await server.withKey(key, 'POST', '/v1/metrics', { resourceMetrics: [] })).ok).toBe(
          true,
        );
        expect((await server.withKey(key, 'POST', '/v1/traces', { resourceSpans: [] })).ok).toBe(
          true,
        );
        expect(await storedLogs()).toBe(1);

        for (const [method, path] of [
          ['GET', '/api/logs'],
          ['GET', '/api/stream'],
          ['POST', '/api/sql'],
        ]) {
          expect((await server.withKey(key, method, path)).status).toBe(403);
        }
      });

      it('are only for oneself or, for an admin, for an app', async () => {
        const { id, browser } = await server.addPerson('owner');
        const app = await server.addApp('not-for-readers');

        const forOwner = (ownerId: string) => ({
          body: { name: 'x', permissions: ['write'], ownerId },
        });

        expect((await server.admin.request('POST', '/api/keys', forOwner(id))).status).toBe(403);
        expect((await server.admin.request('POST', '/api/keys', forOwner('none'))).status).toBe(
          403,
        );
        expect((await browser.request('POST', '/api/keys', forOwner(app.id))).status).toBe(403);
      });

      it.each([
        [{ permissions: ['read'] }],
        [{ name: 'x' }],
        [{ name: 'x', permissions: [] }],
        [{ name: 'x', permissions: ['delete'] }],
        [{ name: 'x', permissions: ['read'], expiresInDays: 0 }],
        [{ name: 'x', permissions: ['read'], expiresInDays: 1.5 }],
        [{ name: 'x', permissions: ['read'], expiresInDays: 99_999 }],
      ])('refuse %j', async (body) => {
        expect((await server.admin.request('POST', '/api/keys', { body })).status).toBe(400);
      });

      it('are shown once and stored as a hash', async () => {
        const { browser } = await server.addPerson('secretive');
        const { key } = await server.addKey(browser, { permissions: ['read'] });

        for (const who of [browser, server.admin]) {
          const list = await (await who.request('GET', '/api/keys')).text();

          expect(list).not.toContain(key);
          expect(list).toContain(key.slice(0, 9));
        }

        const { databasePath } = server.settings;

        for (const file of [databasePath, `${databasePath}-wal`]) {
          expect(readFileSync(file).includes(key)).toBe(false);
        }
      });

      it('cannot create, list or revoke keys', async () => {
        const { key } = await server.addKey(server.admin, { permissions: ['read', 'write'] });

        for (const credentials of [key, SERVER_KEY]) {
          expect((await server.withKey(credentials, 'GET', '/api/keys')).status).toBe(403);
          expect((await server.withKey(credentials, 'POST', '/api/keys', {})).status).toBe(403);
          expect((await server.withKey(credentials, 'DELETE', '/api/keys/x')).status).toBe(403);
        }
      });

      it('are revoked one by one, by their owner or an admin', async () => {
        const { browser } = await server.addPerson('two-keys');
        const other = await server.addPerson('other-person');
        const laptop = await server.addKey(browser, { permissions: ['read'] });
        const mcp = await server.addKey(browser, { permissions: ['read'] });

        const status = async (key: string) =>
          (await server.withKey(key, 'GET', '/api/logs')).status;

        // Both are in the cache now.
        expect([await status(laptop.key), await status(mcp.key)]).toEqual([200, 200]);
        expect((await other.browser.request('DELETE', `/api/keys/${laptop.id}`)).status).toBe(404);
        expect(await status(laptop.key)).toBe(200);
        expect((await browser.request('DELETE', `/api/keys/${laptop.id}`)).status).toBe(200);
        expect([await status(laptop.key), await status(mcp.key)]).toEqual([401, 200]);
        expect((await server.admin.request('DELETE', `/api/keys/${mcp.id}`)).status).toBe(200);
        expect(await status(mcp.key)).toBe(401);
      });

      it('follow what happens to their owner at once', async () => {
        const { id, browser } = await server.addPerson('followed', { canWrite: true });
        const { key } = await server.addKey(browser, { permissions: ['read', 'write'] });
        const send = async () => (await server.withKey(key, 'POST', '/api/logs', LOG)).status;

        const change = (body: { canWrite?: boolean; blocked?: boolean }) =>
          server.admin.request('PATCH', `/api/users/${id}`, { body });

        expect(await send()).toBe(201);
        await change({ canWrite: false });
        expect(await send()).toBe(403);
        await change({ canWrite: true });
        expect(await send()).toBe(201);
        await change({ blocked: true });
        expect(await send()).toBe(401);
      });

      it('expire on time, even when they were just used', async () => {
        const { key } = await server.addKey(server.admin, {
          permissions: ['read'],
          expiresInDays: 1,
        });

        const start = Date.now();

        try {
          setSystemTime(start + DAY - 2_000);
          expect((await server.withKey(key, 'GET', '/api/logs')).status).toBe(200);
          setSystemTime(start + DAY + 2_000);
          expect((await server.withKey(key, 'GET', '/api/logs')).status).toBe(401);
        } finally {
          setSystemTime();
        }
      });

      it('take 900 requests within a minute', async () => {
        const { key } = await server.addApp('busy');
        const statuses = new Set<number>();

        for (let i = 0; i < 900; i++) {
          statuses.add((await server.withKey(key, 'POST', '/api/logs', LOG)).status);
        }

        expect([...statuses]).toEqual([201]);
      });
    });

    it('cannot read the accounts through SQL', async () => {
      const { browser } = await server.addPerson('curious');
      const path = server.settings.databasePath;

      for (const sql of [
        `ATTACH '${path}' AS a`,
        `SELECT * FROM (ATTACH '${path}' AS a)`,
        `SELECT * FROM read_blob('${path}')`,
        `SELECT * FROM read_text('${path}')`,
        `SELECT * FROM '${path}'`,
        `SELECT * FROM sqlite_scan('${path}', 'user')`,
        `SELECT readfile('${path}')`,
        'SELECT * FROM user',
        'SELECT * FROM apikey',
      ]) {
        const response = await browser.request('POST', '/api/sql', { body: { sql } });

        expect([sql, response.status]).toEqual([sql, 400]);
      }
    });
  });
}
