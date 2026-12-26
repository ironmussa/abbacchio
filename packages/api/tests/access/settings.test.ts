import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { accessSettings } from '../../src/access/settings.js';

const directory = mkdtempSync(join(tmpdir(), 'abbacchio-settings-'));

const USERS = {
  ABBACCHIO_AUTH: 'users',
  ABBACCHIO_AUTH_SECRET: 'x'.repeat(32),
  ABBACCHIO_AUTH_DB: join(directory, 'auth.db'),
  ABBACCHIO_DATA_DIR: directory,
  ABBACCHIO_PUBLIC_URL: 'https://logs.example.com',
  SQLITE_PATH: join(directory, 'logs.db'),
  NODE_ENV: 'production',
};

describe('accessSettings', () => {
  it('stays open in development and with ALLOW_ANON', () => {
    expect(accessSettings({})).toEqual({ mode: 'open' });
    expect(accessSettings({ NODE_ENV: 'production', ALLOW_ANON: 'true' })).toEqual({
      mode: 'open',
    });
    expect(accessSettings({ ABBACCHIO_AUTH: '' })).toEqual({ mode: 'open' });
  });

  it('uses API_KEY when that is all there is', () => {
    expect(accessSettings({ API_KEY: 'k', NODE_ENV: 'production' })).toEqual({
      mode: 'key',
      apiKey: 'k',
    });
  });

  it('refuses production without any access control', () => {
    expect(() => accessSettings({ NODE_ENV: 'production' })).toThrow('API_KEY');
  });

  it('reads a complete users mode', () => {
    const settings = accessSettings({
      ...USERS,
      ABBACCHIO_ADMIN_EMAIL: ' Admin@Example.com ',
      ABBACCHIO_ADMIN_PASSWORD: 'secret',
    });

    expect(settings).toMatchObject({
      mode: 'users',
      users: {
        publicUrl: 'https://logs.example.com',
        allowLoopback: false,
        admin: { email: 'admin@example.com', password: 'secret' },
        resetAdmin: false,
      },
    });
  });

  it.each([
    [{ ABBACCHIO_AUTH: 'yes' }, 'ABBACCHIO_AUTH'],
    [{ ABBACCHIO_AUTH_SECRET: undefined }, 'ABBACCHIO_AUTH_SECRET'],
    [{ ABBACCHIO_AUTH_SECRET: 'short' }, 'ABBACCHIO_AUTH_SECRET'],
    [{ ABBACCHIO_PUBLIC_URL: undefined }, 'ABBACCHIO_PUBLIC_URL'],
    [{ ABBACCHIO_PUBLIC_URL: 'logs.example.com' }, 'ABBACCHIO_PUBLIC_URL'],
    [{ ABBACCHIO_PUBLIC_URL: 'https://example.com/logs' }, 'ABBACCHIO_PUBLIC_URL'],
    [{ ALLOW_ANON: 'true' }, 'ALLOW_ANON'],
    [{ ABBACCHIO_AUTH_DB: join(directory, 'archive', 'auth.db') }, 'ABBACCHIO_AUTH_DB'],
    [{ ABBACCHIO_AUTH_DB: USERS.SQLITE_PATH }, 'ABBACCHIO_AUTH_DB'],
  ])('refuses %o, naming the setting', (change, name) => {
    expect(() => accessSettings({ ...USERS, ...change })).toThrow(name);
  });

  it('sees through a link into the archive', () => {
    const real = mkdtempSync(join(tmpdir(), 'abbacchio-link-'));

    mkdirSync(join(real, 'archive'));
    symlinkSync(join(real, 'archive'), join(real, 'elsewhere'));

    expect(() =>
      accessSettings({
        ...USERS,
        ABBACCHIO_DATA_DIR: real,
        ABBACCHIO_AUTH_DB: join(real, 'elsewhere', 'auth.db'),
      }),
    ).toThrow('ABBACCHIO_AUTH_DB');
  });

  it('needs no public URL in development', () => {
    expect(
      accessSettings({
        ...USERS,
        NODE_ENV: 'development',
        ABBACCHIO_PUBLIC_URL: undefined,
        PORT: '4321',
      }),
    ).toMatchObject({ users: { publicUrl: 'http://localhost:4321', allowLoopback: true } });
  });
});
