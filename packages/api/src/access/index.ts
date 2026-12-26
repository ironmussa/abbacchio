import type { Hono } from 'hono';

import { accessMiddleware, Authenticator, type Access } from './access.js';
import type { AccessSettings } from './settings.js';

export { stillAllowed, type Access } from './access.js';

export { accessSettings, SettingsError } from './settings.js';

/** Opens the accounts in users mode; the other modes need nothing. */
export async function openAccess(settings: AccessSettings): Promise<Access> {
  if (settings.mode !== 'users') return settings;

  // Only here, so the other modes do not load the authentication library.
  const { Accounts } = await import('./accounts.js');
  const { accountRoutes } = await import('./account-routes.js');
  const accounts = await Accounts.open(settings.users);

  return {
    mode: 'users',
    authenticator: new Authenticator(accounts, settings),
    routes: accountRoutes(accounts),
    close: () => accounts.close(),
  };
}

/** Guards the API and adds the routes about accounts. Call it before adding the other routes. */
export function protect(app: Hono, access: Access): void {
  const guard = accessMiddleware(access);

  if (guard) {
    app.use('/api/*', guard);
    app.use('/v1/*', guard);
  }

  if (access.mode === 'users') app.route('/', access.routes);
  else app.get('/api/auth/me', (c) => c.json({ mode: access.mode, user: null }));
}
