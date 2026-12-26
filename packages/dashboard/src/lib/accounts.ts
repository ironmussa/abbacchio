/** Requests about the session, people, apps and API keys. */
import { sendJson } from './api';

export type Role = 'admin' | 'reader' | 'app';

export type KeyPermission = 'read' | 'write';

export interface Account {
  id: string;
  name: string;
  /** Null for an app. */
  email: string | null;
  role: Role;
  canWrite: boolean;
  blocked: boolean;
  mustChangePassword: boolean;
  createdAt: string;
}

export interface SessionUser extends Account {
  permissions: string[];
}

export interface Session {
  mode: 'open' | 'key' | 'users';
  user: SessionUser | null;
}

export interface ApiKey {
  id: string;
  name: string | null;
  start: string | null;
  ownerId: string;
  permissions: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  owner: { id: string; name: string; role: Role } | null;
}

export interface NewKey {
  name: string;
  permissions: KeyPermission[];
  expiresInDays: number | null;
  ownerId?: string;
}

interface Done {
  success: true;
}

// Sign-in answers 401 to a wrong password: that is not a lost session.
const plainFetch = (input: string, init?: RequestInit) => fetch(input, init);

export const getSession = () => sendJson<Session>('GET', '/api/auth/me', undefined, plainFetch);

export const signIn = (email: string, password: string) =>
  sendJson<Done>('POST', '/api/auth/sign-in', { email, password }, plainFetch);

export const signOut = () => sendJson<Done>('POST', '/api/auth/sign-out', undefined, plainFetch);

export const changePassword = (currentPassword: string, newPassword: string) =>
  sendJson<Done>('POST', '/api/auth/password', { currentPassword, newPassword });

export const listAccounts = async () =>
  (await sendJson<{ users: Account[] }>('GET', '/api/users')).users;

export const createPerson = (person: {
  name: string;
  email: string;
  role: Role;
  canWrite: boolean;
}) => sendJson<{ user: Account; temporaryPassword: string }>('POST', '/api/users', person);

export const createApp = (name: string) =>
  sendJson<{ user: Account }>('POST', '/api/users', { name, role: 'app' });

export const updateAccount = (
  id: string,
  changes: { role?: Role; canWrite?: boolean; blocked?: boolean },
) => sendJson<{ user: Account }>('PATCH', `/api/users/${encodeURIComponent(id)}`, changes);

export const deleteAccount = (id: string) =>
  sendJson<Done>('DELETE', `/api/users/${encodeURIComponent(id)}`);

export const resetPassword = (id: string) =>
  sendJson<{ temporaryPassword: string }>('POST', `/api/users/${encodeURIComponent(id)}/password`);

export const listKeys = async () => (await sendJson<{ keys: ApiKey[] }>('GET', '/api/keys')).keys;

export const createKey = (key: NewKey) =>
  sendJson<{ key: string; details: ApiKey }>('POST', '/api/keys', { ...key });

export const revokeKey = (id: string) =>
  sendJson<Done>('DELETE', `/api/keys/${encodeURIComponent(id)}`);
