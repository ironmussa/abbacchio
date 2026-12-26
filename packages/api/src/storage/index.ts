import { homedir } from 'os';
import { join, resolve } from 'path';

import { resolveDbPath } from '../lib/database.js';
import { SqliteStore } from './sqlite-store.js';
import type { TelemetryStore } from './store.js';

const ENGINES = ['sqlite', 'duckdb-parquet'] as const;

export type Engine = (typeof ENGINES)[number];

let instance: TelemetryStore | null = null;

/**
 * `bun --hot` evaluates this module again and forgets `instance`, but the old
 * store still holds the DuckDB file: it is kept here to be closed first.
 */
const survivor: { [key: symbol]: TelemetryStore | undefined } = globalThis;
const SURVIVOR = Symbol.for('abbacchio.store');

/** The engine ABBACCHIO_STORAGE names. */
export function engine(): Engine {
  const name = process.env.ABBACCHIO_STORAGE || 'sqlite';
  const known = ENGINES.find((e) => e === name);

  if (!known) {
    throw new Error(`ABBACCHIO_STORAGE must be ${ENGINES.join(' or ')}, not "${name}"`);
  }

  return known;
}

/** Directory of the duckdb-parquet storage. */
export function dataDirectory(configured = process.env.ABBACCHIO_DATA_DIR): string {
  if (!configured) return join(homedir(), '.abbacchio');

  return configured.startsWith('~/') ? join(homedir(), configured.slice(2)) : resolve(configured);
}

function archiveLimit(raw = process.env.ABBACCHIO_ARCHIVE_MAX_BYTES): number | undefined {
  if (!raw) return undefined;

  const bytes = Number(raw);

  if (!Number.isFinite(bytes) || bytes <= 0) {
    throw new Error('ABBACCHIO_ARCHIVE_MAX_BYTES must be a number of bytes above 0');
  }

  return bytes;
}

/** Opens the DuckDB and Parquet store with the settings of the environment. */
export async function openDuckDbStore() {
  const { DuckDbStore } = await import('./duckdb/duckdb-store.js');

  return DuckDbStore.open({
    directory: dataDirectory(),
    maxArchiveBytes: archiveLimit(),
    memoryLimit: process.env.ABBACCHIO_DUCKDB_MEMORY || undefined,
  });
}

/** Opens the engine ABBACCHIO_STORAGE names. The server calls it before it accepts requests. */
export async function openStore(): Promise<TelemetryStore> {
  if (instance) return instance;

  if (engine() === 'sqlite') return getStore();

  await survivor[SURVIVOR]?.close();
  survivor[SURVIVOR] = undefined;
  instance = await openDuckDbStore();
  survivor[SURVIVOR] = instance;

  return instance;
}

/** The server's store. SQLite opens on first use; other engines need `openStore` first. */
export function getStore(): TelemetryStore {
  if (instance) return instance;

  if (engine() !== 'sqlite') throw new Error('The store is not open: call openStore() first');

  instance = new SqliteStore();

  return instance;
}

export async function resetStore(): Promise<void> {
  const closing = instance;

  instance = null;
  survivor[SURVIVOR] = undefined;
  await closing?.close();
}

/** What the startup banner says about the storage. */
export function describeStorage(): { engine: string; path: string } {
  return engine() === 'sqlite'
    ? { engine: 'SQLite', path: resolveDbPath() }
    : { engine: 'DuckDB + Parquet', path: dataDirectory() };
}
