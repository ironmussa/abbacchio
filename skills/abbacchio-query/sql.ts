#!/usr/bin/env bun
/**
 * Runs one read-only SQL query against Abbacchio and prints the rows.
 *
 *   bun sql.ts "SELECT level_label, COUNT(*) AS n FROM logs GROUP BY 1"
 *   bun sql.ts --json "SELECT * FROM traces LIMIT 5"
 *   echo "SELECT 1" | bun sql.ts
 *   bun sql.ts --schema          # the columns of each table, as the server has them now
 *
 * ABBACCHIO_URL overrides http://localhost:4000.
 */

const ENDPOINT = process.env.ABBACCHIO_URL || process.env.OTLP_ENDPOINT || 'http://localhost:4000';
const MAX_CELL = 160;

/** What SQLite returns for a column: text (JSON included), a number or NULL. */
type Cell = string | number | null;

type Row = Record<string, Cell>;

interface SqlResult {
  columns: string[];
  rows: Row[];
  rowCount: number;
  executionTimeMs?: number;
}

async function run(query: string): Promise<SqlResult> {
  let response: Response;

  try {
    response = await fetch(`${ENDPOINT}/api/sql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: query }),
    });
  } catch {
    console.error(`Abbacchio is not reachable at ${ENDPOINT}.`);
    console.error('Start it (bunx @abbacchio/api) or set ABBACCHIO_URL.');
    process.exit(2);
  }

  const body = (await response.json()) as Partial<SqlResult> & { error?: string };

  if (!response.ok || body.error) {
    console.error(`Query failed (${response.status}): ${body.error ?? 'unknown error'}`);
    process.exit(1);
  }

  const rows = body.rows ?? [];

  return {
    columns: body.columns ?? Object.keys(rows[0] ?? {}),
    rows,
    rowCount: body.rowCount ?? rows.length,
    executionTimeMs: body.executionTimeMs,
  };
}

function cell(value: Cell | undefined): string {
  const text = String(value ?? '').replace(/\s+/g, ' ');

  return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL - 1)}…` : text;
}

function printTable(result: SqlResult): void {
  if (result.rows.length === 0) {
    console.log('(no rows)');

    return;
  }

  const table = result.rows.map((row) => result.columns.map((column) => cell(row[column])));

  const widths = result.columns.map((column, i) =>
    Math.max(column.length, ...table.map((line) => line[i].length)),
  );

  const line = (cells: string[]) =>
    cells
      .map((text, i) => text.padEnd(widths[i]))
      .join('  ')
      .trimEnd();

  console.log(line(result.columns));
  console.log(line(widths.map((width) => '-'.repeat(width))));

  for (const cells of table) console.log(line(cells));
  const took = result.executionTimeMs === undefined ? '' : ` in ${result.executionTimeMs} ms`;
  console.log(`\n${result.rowCount} row(s)${took}`);
}

async function printSchema(): Promise<void> {
  // The endpoint rejects sqlite_master and PRAGMA, so the columns come from a row.
  for (const table of ['logs', 'traces', 'metrics']) {
    const sample = await run(`SELECT * FROM ${table} LIMIT 1`);

    const columns =
      sample.columns.length > 0
        ? sample.columns.join(', ')
        : '(empty table: no row to read the columns from)';

    console.log(`${table}: ${columns}\n`);
  }
}

const args = process.argv.slice(2);

if (args.includes('--schema')) {
  await printSchema();
} else {
  const json = args.includes('--json');
  const query = args.filter((arg) => !arg.startsWith('--')).join(' ') || (await Bun.stdin.text());

  if (!query.trim()) {
    console.error('Usage: bun sql.ts [--json] "SELECT ..."   |   bun sql.ts --schema');
    process.exit(1);
  }

  const result = await run(query);

  if (json) console.log(JSON.stringify(result.rows, null, 2));
  else printTable(result);
}
