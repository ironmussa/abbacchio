import { Database } from 'bun:sqlite';

import type { Cell } from './connection.js';
import type { DuckDbStore } from './duckdb-store.js';
import { KINDS, TABLES, type Kind } from './schema.js';

const BATCH = 20_000;

/** Values an old SQLite row may hold where DuckDB needs another one. */
const REPLACED = new Map([
  ['attributes', "COALESCE(attributes, '{}')"],
  ['data', "COALESCE(data, '{}')"],
  ['source_verified', 'source_verified = 1'],
]);

/**
 * Copies a `logs.db` into an empty store, oldest rows first, and archives the
 * finished days. The SQLite file is opened read-only.
 */
export async function importSqlite(
  path: string,
  store: DuckDbStore,
  onProgress: (kind: Kind, rows: number) => void = () => {},
): Promise<Record<Kind, number>> {
  if (!store.isEmpty) {
    throw new Error('The DuckDB storage already has data: import before the first use');
  }

  const source = new Database(path, { readonly: true });
  const imported: Record<Kind, number> = { logs: 0, metrics: 0, traces: 0 };

  try {
    for (const kind of KINDS) {
      const columns = TABLES[kind].columns
        .map(([name]) => name)
        .filter((name) => name !== 'seq')
        .map((name) => REPLACED.get(name) ?? name);

      let after = -1;

      for (;;) {
        // SAFETY: every selected column is text, a number or NULL.
        const rows = source
          .prepare(
            `SELECT rowid, ${columns.join(', ')} FROM ${kind} WHERE rowid > ? ORDER BY rowid LIMIT ${BATCH}`,
          )
          .values(after) as Cell[][];

        if (rows.length === 0) break;

        after = Number(rows[rows.length - 1][0]);
        await store.load(
          kind,
          rows.map((row) => row.slice(1)),
        );
        imported[kind] += rows.length;
        onProgress(kind, imported[kind]);
      }
    }
  } finally {
    source.close();
  }

  await store.maintain();

  return imported;
}
