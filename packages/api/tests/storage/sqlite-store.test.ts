import { join } from 'path';

import { SqliteStore } from '../../src/storage/sqlite-store.js';
import { describeStoreContract } from './store-contract.js';

describeStoreContract(
  'sqlite',
  (directory) => new SqliteStore({ path: join(directory, 'logs.db'), ttlMs: 0, maxLogs: 0 }),
);
