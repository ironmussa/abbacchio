/**
 * How the server decides who may use it, from the environment:
 *
 *   users   ABBACCHIO_AUTH=users: accounts, roles and API keys
 *   key     API_KEY: one key that can do everything
 *   open    neither: no credentials
 */
import { realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, resolve, sep } from 'path';

import { resolveDbPath } from '../lib/database.js';
import { dataDirectory } from '../storage/index.js';

export const MIN_PASSWORD_LENGTH = 12;

const MIN_SECRET_LENGTH = 32;

export interface FirstAdmin {
  email: string;
  password: string;
}

export interface UsersSettings {
  secret: string;
  /** Origin of the dashboard: the only one whose cookie requests may change state. */
  publicUrl: string;
  /** Also accept pages served from this machine, such as Vite's. */
  allowLoopback: boolean;
  databasePath: string;
  admin?: FirstAdmin;
  resetAdmin: boolean;
}

export type AccessSettings =
  | { mode: 'open' }
  | { mode: 'key'; apiKey: string }
  | { mode: 'users'; apiKey?: string; users: UsersSettings };

/** A setting that must be fixed before the server can start. */
export class SettingsError extends Error {}

interface Environment {
  [name: string]: string | undefined;
}

function parsePublicUrl(raw: string | undefined, production: boolean, port: string): string {
  if (!raw) {
    if (production) {
      throw new SettingsError(
        'ABBACCHIO_PUBLIC_URL is required with ABBACCHIO_AUTH=users in production: the address people open, such as https://logs.example.com',
      );
    }

    return `http://localhost:${port}`;
  }

  const url = URL.canParse(raw) ? new URL(raw) : null;

  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new SettingsError('ABBACCHIO_PUBLIC_URL must be an http:// or https:// address');
  }

  if (url.pathname !== '/' || url.search || url.hash) {
    throw new SettingsError('ABBACCHIO_PUBLIC_URL must not have a path: only the origin');
  }

  return url.origin;
}

/** The path with the symbolic links of its existing part resolved. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);

    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** `/api/sql` reads the telemetry files, so the accounts must be in none of them. */
function resolveAccountsPath(env: Environment): string {
  const configured = env.ABBACCHIO_AUTH_DB || '~/.abbacchio/auth.db';

  const path = resolve(
    configured.startsWith('~/') ? join(homedir(), configured.slice(2)) : configured,
  );

  const real = realPath(path);
  const archive = realPath(join(dataDirectory(env.ABBACCHIO_DATA_DIR), 'archive'));

  if (real === archive || real.startsWith(archive + sep)) {
    throw new SettingsError(
      `ABBACCHIO_AUTH_DB must not be inside ${archive}: SQL queries can read that directory`,
    );
  }

  if (real === realPath(resolve(resolveDbPath(env.SQLITE_PATH)))) {
    throw new SettingsError('ABBACCHIO_AUTH_DB must not be the same file as SQLITE_PATH');
  }

  return path;
}

function parseAdmin(env: Environment): FirstAdmin | undefined {
  const email = env.ABBACCHIO_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.ABBACCHIO_ADMIN_PASSWORD;

  return email && password ? { email, password } : undefined;
}

function usersSettings(env: Environment): UsersSettings {
  const production = env.NODE_ENV === 'production';
  const secret = env.ABBACCHIO_AUTH_SECRET;

  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new SettingsError(
      `ABBACCHIO_AUTH_SECRET must have at least ${MIN_SECRET_LENGTH} characters (openssl rand -base64 32)`,
    );
  }

  if (env.ALLOW_ANON === 'true') {
    throw new SettingsError(
      'ALLOW_ANON=true and ABBACCHIO_AUTH=users contradict each other: remove one of them',
    );
  }

  return {
    secret,
    publicUrl: parsePublicUrl(env.ABBACCHIO_PUBLIC_URL, production, env.PORT || '4000'),
    allowLoopback: !production,
    databasePath: resolveAccountsPath(env),
    admin: parseAdmin(env),
    resetAdmin: env.ABBACCHIO_ADMIN_RESET === 'true',
  };
}

export function accessSettings(env: Environment = process.env): AccessSettings {
  const apiKey = env.API_KEY || undefined;

  if (env.ABBACCHIO_AUTH) {
    if (env.ABBACCHIO_AUTH !== 'users') {
      throw new SettingsError(`ABBACCHIO_AUTH must be "users", not "${env.ABBACCHIO_AUTH}"`);
    }

    return { mode: 'users', apiKey, users: usersSettings(env) };
  }

  if (apiKey) return { mode: 'key', apiKey };

  if (env.NODE_ENV === 'production' && env.ALLOW_ANON !== 'true') {
    throw new SettingsError(
      'API_KEY is required in production. Set API_KEY (openssl rand -base64 32), ABBACCHIO_AUTH=users for accounts, or ALLOW_ANON=true to opt into anonymous access.',
    );
  }

  return { mode: 'open' };
}
