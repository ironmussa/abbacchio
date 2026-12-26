/**
 * Where the tools read rows from: the SQLite file, or a server, which is the only
 * way to read one on another machine or one that stores in DuckDB.
 */
import { Database, SQLiteError } from 'bun:sqlite';
import { existsSync } from 'fs';

import { requestServer, type ApiTarget } from './server-request.js';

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

/** Text the server's check of SQLite queries could take for SQL, although it is inside quotes. */
const LOOKS_LIKE_SQL =
  /;|--|\/\*|\b(ATTACH|DETACH|PRAGMA|LOAD_EXTENSION|SQLITE_MASTER|LIMIT)\b|pragma_/i;

function literal(value: SqlParam, storage: Storage): string {
  if (isNumber(value)) return String(value);

  if (storage === 'sqlite' && LOOKS_LIKE_SQL.test(value)) {
    return `CAST(X'${Buffer.from(value).toString('hex')}' AS TEXT)`;
  }

  return `'${value.replaceAll("'", "''")}'`;
}

export type Storage = 'sqlite' | 'duckdb-parquet';

/** Queries `POST /api/sql` of a server. */
export class ServerSource implements RowSource {
  constructor(
    private readonly target: ApiTarget,
    /** What the server stores in. When not given, the server is asked. */
    private storage?: Storage,
  ) {}

  problem(): string | null {
    return null;
  }

  async all<Row>(sql: string, params: SqlParam[] = []): Promise<Row[]> {
    this.storage ??= await this.askStorage();

    const { storage } = this;
    let next = 0;

    // LIKE ignores case in SQLite; in DuckDB, only ILIKE does.
    const query = storage === 'sqlite' ? sql : sql.replace(/\bLIKE\b/g, 'ILIKE');
    // The endpoint takes no parameters.
    const text = query.replace(/\?/g, () => literal(params[next++], storage));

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

  private async askStorage(): Promise<Storage> {
    // SAFETY: only compared with the names this version knows.
    const { storage } = JSON.parse(await requestServer(this.target, '/health')) as {
      storage?: string;
    };

    if (storage === 'sqlite' || storage === 'duckdb-parquet') return storage;

    throw new Error(
      `The server at ${this.target.url} does not say what it stores in: update it to the version of this MCP server.`,
    );
  }

  private async request(sql: string): Promise<SqlResult> {
    // SAFETY: the endpoint's result; `rows` is checked below.
    const { rows, truncated } = JSON.parse(
      await requestServer(this.target, '/api/sql', { sql }),
    ) as Partial<SqlResult>;

    if (!rows) throw new Error(`${this.target.url}/api/sql did not answer with rows`);

    return { rows, truncated: truncated === true };
  }
}
