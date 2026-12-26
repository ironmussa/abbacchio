import { Hono } from 'hono';

import { protect, type Access } from '../../src/access/index.js';
import routes from '../../src/routes/index.js';

interface CreateTestAppOptions {
  apiKey?: string;
}

/** An app with the server's routes behind the server's access rules. */
export function createAppWithAccess(access: Access): Hono {
  const app = new Hono();

  protect(app, access);
  app.route('/', routes);

  return app;
}

/**
 * Creates an isolated Hono app instance for testing
 */
export function createTestApp({ apiKey }: CreateTestAppOptions = {}): Hono {
  return createAppWithAccess(apiKey ? { mode: 'key', apiKey } : { mode: 'open' });
}
