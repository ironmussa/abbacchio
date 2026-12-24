import { SqliteStore } from './sqlite-store.js';
import type { TelemetryStore } from './store.js';

let instance: TelemetryStore | null = null;

/** The server's store, opened on first use. The one place that picks an engine. */
export function getStore(): TelemetryStore {
  instance ??= new SqliteStore();

  return instance;
}

export async function resetStore(): Promise<void> {
  const closing = instance;

  instance = null;
  await closing?.close();
}
