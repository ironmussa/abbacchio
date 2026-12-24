/**
 * Where the tools read rows from: the SQLite file, or the server when its
 * storage is DuckDB, which only one process can open.
 */
import { Database, SQLiteError } from 'bun:sqlite';
import { existsSync } from 'fs';

import type { ApiTarget } from './api-tools.js';

/** A value of a result column. */
type SqlValue = string | number | bigint | boolean | Uint8Array | null;

export interface SqlRow {
  [column: string]: SqlValue;
}

export interface SqlResult {
  rows: SqlRow[];
  truncated: boolean;
}

export type SqlParam = string | number;

export interface RowSource {
  /** Why nothing can be read, or null. */
  problem(): string | null;
  /** A query of this package, with `?` parameters. */
  all<Row>(sql: string, params?: SqlParam[]): Promise<Row[]>;
  /** A query written by the user; refuses anything but a SELECT. */
  query(sql: string): Promise<SqlResult>;
}

export const MAX_SQL_ROWS = 500;

const READ_ONLY_ONLY = 'Only read-only SELECT queries are allowed.';

export class SqliteSource implements RowSource {
  constructor(private readonly path: string) {}

  problem(): string | null {
    return existsSync(this.path) ? null : `Database not found at ${this.path}.`;
  }

  private with<T>(empty: T, work: (db: Database) => T): T {
    if (!existsSync(this.path)) return empty;

    const db = new Database(this.path, { readonly: true });

    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  async all<Row>(sql: string, params: SqlParam[] = []): Promise<Row[]> {
    return this.with<Row[]>([], (db) => db.prepare<Row, SqlParam[]>(sql).all(...params));
  }

  async query(sql: string): Promise<SqlResult> {
    return this.with<SqlResult>({ rows: [], truncated: false }, (db) => {
      // PRAGMA/ATTACH/DETACH are refused outright as they act on the connection.
      // Anything else that writes (incl. WITH ... DELETE) fails because the
      // database is opened read-only, and a statement that returns no columns
      // is not a query.
      if (/^\s*(PRAGMA|ATTACH|DETACH)\b/i.test(sql)) throw new Error(READ_ONLY_ONLY);

      const stmt = db.prepare<SqlRow, []>(sql);

      if (stmt.columnNames.length === 0) throw new Error(READ_ONLY_ONLY);

      const rows: SqlRow[] = [];

      try {
        for (const row of stmt.iterate()) {
          if (rows.length === MAX_SQL_ROWS) return { rows, truncated: true };
          rows.push(row);
        }
      } catch (err) {
        if (err instanceof SQLiteError && err.code?.startsWith('SQLITE_READONLY'))
          throw new Error(READ_ONLY_ONLY);

        throw err;
      }

      return { rows, truncated: false };
    });
  }
}

const isNumber = (value: SqlParam): value is number => typeof value === 'number';

const literal = (value: SqlParam) =>
  isNumber(value) ? String(value) : `'${value.replaceAll("'", "''")}'`;

/** Queries `POST /api/sql` of a server that stores in DuckDB. */
export class ServerSource implements RowSource {
  constructor(private readonly target: ApiTarget) {}

  problem(): string | null {
    return null;
  }

  async all<Row>(sql: string, params: SqlParam[] = []): Promise<Row[]> {
    let next = 0;

    // The endpoint takes no parameters. LIKE ignores case in SQLite, ILIKE does in DuckDB.
    const text = sql.replace(/\bLIKE\b/g, 'ILIKE').replace(/\?/g, () => literal(params[next++]));

    // SAFETY: both engines name the columns alike; callers name the row shape of their SELECT.
    return (await this.request(text)).rows as Row[];
  }

  async query(sql: string): Promise<SqlResult> {
    const { rows, truncated } = await this.request(sql);

    return {
      rows: rows.slice(0, MAX_SQL_ROWS),
      truncated: truncated || rows.length > MAX_SQL_ROWS,
    };
  }

  private async request(sql: string): Promise<SqlResult> {
    const { url, key } = this.target;
    const headers = new Headers({ 'Content-Type': 'application/json' });

    if (key) headers.set('X-API-KEY', key);

    const response = await fetch(`${url}/api/sql`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sql }),
    }).catch((err) => {
      throw new Error(
        `Could not reach the Abbacchio API at ${url}. Its storage is DuckDB, which only the server can read: start it or set ABBACCHIO_URL.`,
        { cause: err },
      );
    });

    // SAFETY: the endpoint answers with a result or an error; both fields are checked below.
    const body = (await response.json()) as Partial<SqlResult> & { error?: string };

    if (!response.ok || !body.rows) {
      throw new Error(body.error ?? `HTTP ${response.status} from /api/sql`);
    }

    return { rows: body.rows, truncated: body.truncated === true };
  }
}
