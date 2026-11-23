import { Play, Loader2, Clock, AlertCircle, History, X } from 'lucide-react';
import { useRef, useCallback, useMemo } from 'react';

import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useSqlQuery } from '@/hooks/useSqlQuery';
import { isJsonContainer } from '@/lib/guards';
import { tokenizeSql, type TokenType } from '@/lib/sql-tokenizer';

const TOKEN_CLASSES: Record<TokenType, string> = {
  keyword: 'text-sql-keyword font-semibold',
  function: 'text-sql-function',
  string: 'text-sql-string',
  number: 'text-sql-number',
  operator: 'text-sql-operator',
  comment: 'text-sql-comment italic',
  plain: '',
};

function SqlHighlight({ code }: { code: string }) {
  const tokens = useMemo(() => tokenizeSql(code), [code]);

  return (
    <>
      {tokens.map((token, i) =>
        token.type === 'plain' ? (
          <span key={i}>{token.value}</span>
        ) : (
          <span key={i} className={TOKEN_CLASSES[token.type]}>
            {token.value}
          </span>
        ),
      )}
      {/* Trailing newline to match textarea behavior */}
      {'\n'}
    </>
  );
}

const EXAMPLE_QUERIES = [
  { label: 'All logs', sql: 'SELECT * FROM logs LIMIT 100' },
  {
    label: 'Count by level',
    sql: 'SELECT level_label, COUNT(*) as count FROM logs GROUP BY level_label ORDER BY count DESC',
  },
  {
    label: 'Errors only',
    sql: 'SELECT time, msg, data FROM logs WHERE level >= 50 ORDER BY time DESC LIMIT 100',
  },
  {
    label: 'JSON field',
    sql: "SELECT msg, json_extract(data, '$.key') as value FROM logs WHERE json_extract(data, '$.key') IS NOT NULL LIMIT 100",
  },
  {
    label: 'By namespace',
    sql: 'SELECT namespace, COUNT(*) as count FROM logs WHERE namespace IS NOT NULL GROUP BY namespace ORDER BY count DESC',
  },
  {
    label: 'Recent 1h',
    sql: "SELECT * FROM logs WHERE time > (strftime('%s','now') * 1000 - 3600000) ORDER BY time DESC LIMIT 100",
  },
];

const SCHEMA_INFO = [
  { column: 'id', type: 'TEXT', description: 'Unique log ID' },
  { column: 'level', type: 'INTEGER', description: 'Numeric level (10-60)' },
  { column: 'level_label', type: 'TEXT', description: 'trace, debug, info, warn, error, fatal' },
  { column: 'time', type: 'INTEGER', description: 'Unix timestamp (ms)' },
  { column: 'msg', type: 'TEXT', description: 'Log message' },
  { column: 'namespace', type: 'TEXT', description: 'Logger namespace' },
  { column: 'channel', type: 'TEXT', description: 'Channel name' },
  {
    column: 'data',
    type: 'TEXT (JSON)',
    description: "JSON payload - use json_extract(data, '$.field')",
  },
];

export function SqlQueryPanel() {
  const {
    sql,
    setSql,
    result,
    error,
    isExecuting,
    history,
    execute,
    navigateHistory,
    clearResult,
  } = useSqlQuery();

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);

  const handleScroll = useCallback(() => {
    if (textareaRef.current && preRef.current) {
      preRef.current.scrollTop = textareaRef.current.scrollTop;
      preRef.current.scrollLeft = textareaRef.current.scrollLeft;
    }
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        execute();
      }

      // Arrow up/down for history when at start/end of input
      if (e.key === 'ArrowUp' && e.altKey) {
        e.preventDefault();
        navigateHistory('up');
      }

      if (e.key === 'ArrowDown' && e.altKey) {
        e.preventDefault();
        navigateHistory('down');
      }
    },
    [execute, navigateHistory],
  );

  const handleExampleClick = useCallback(
    (exampleSql: string) => {
      setSql(exampleSql);
      textareaRef.current?.focus();
    },
    [setSql],
  );

  return (
    <div className="flex h-full flex-col">
      {/* SQL Editor */}
      <div className="space-y-2 border-b border-border p-3">
        <div className="flex max-w-[50%] items-start gap-2">
          <div className="relative max-h-[400px] min-h-[160px] flex-1 overflow-hidden rounded-md border border-border bg-muted/30 focus-within:ring-2 focus-within:ring-ring">
            <pre
              ref={preRef}
              className="sql-editor-backdrop pointer-events-none absolute inset-0 m-0 overflow-hidden whitespace-pre-wrap break-words p-3 font-mono text-sm"
              aria-hidden="true"
            >
              <code>
                {sql ? (
                  <SqlHighlight code={sql} />
                ) : (
                  <span className="text-muted-foreground">SELECT * FROM logs LIMIT 100</span>
                )}
              </code>
            </pre>
            <textarea
              ref={textareaRef}
              value={sql}
              onChange={(e) => setSql(e.target.value)}
              onKeyDown={handleKeyDown}
              onScroll={handleScroll}
              className="relative h-full max-h-[400px] min-h-[160px] w-full resize-y bg-transparent p-3 font-mono text-sm text-transparent caret-current selection:bg-primary/20 focus:outline-none"
              placeholder=""
              spellCheck={false}
              style={{ caretColor: 'hsl(var(--foreground))' }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Button
              onClick={() => execute()}
              disabled={isExecuting || !sql.trim()}
              size="sm"
              className="gap-1.5"
            >
              {isExecuting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              Run
            </Button>
            {result && (
              <Button onClick={clearResult} variant="ghost" size="sm" className="gap-1.5">
                <X className="h-3.5 w-3.5" />
                Clear
              </Button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>Ctrl+Enter to execute</span>
          <span className="text-border">|</span>
          <span>Alt+Up/Down for history</span>
          <span className="text-border">|</span>
          <span>Queries all channels</span>
          {result && (
            <>
              <span className="text-border">|</span>
              <span className="flex items-center gap-1">
                <Clock className="h-3 w-3" />
                {result.executionTimeMs}ms
              </span>
              <span className="text-border">|</span>
              <span>
                {result.rowCount} row{result.rowCount !== 1 ? 's' : ''}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Error display */}
      {error && (
        <div className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive">
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
          <pre className="whitespace-pre-wrap font-mono text-xs">{error}</pre>
        </div>
      )}

      {/* Results table */}
      {result && result.columns.length > 0 ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          <ScrollArea className="flex-1">
            <div className="min-w-max">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10 bg-background">
                  <tr className="border-b border-border">
                    <th className="w-10 bg-muted/30 px-3 py-2 text-left text-xs font-medium text-muted-foreground">
                      #
                    </th>
                    {result.columns.map((col) => (
                      <th
                        key={col}
                        className="whitespace-nowrap bg-muted/30 px-3 py-2 text-left text-xs font-medium text-muted-foreground"
                      >
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row, i) => (
                    <tr
                      key={i}
                      className="border-b border-border/50 transition-colors hover:bg-muted/20"
                    >
                      <td className="px-3 py-1.5 font-mono text-xs tabular-nums text-muted-foreground">
                        {i + 1}
                      </td>
                      {result.columns.map((col) => {
                        const val = row[col];

                        const display =
                          val === null
                            ? 'NULL'
                            : isJsonContainer(val)
                              ? JSON.stringify(val)
                              : String(val);

                        const isNull = val === null;
                        const isLongText = display.length > 100;

                        return (
                          <td
                            key={col}
                            className={`px-3 py-1.5 font-mono text-xs ${isNull ? 'italic text-muted-foreground' : ''} ${isLongText ? 'max-w-[400px] truncate' : 'whitespace-nowrap'}`}
                            title={isLongText ? display : undefined}
                          >
                            {display}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </ScrollArea>
        </div>
      ) : !error ? (
        /* Schema helper when no results yet */
        <ScrollArea className="flex-1">
          <div className="space-y-6 p-4">
            {/* Schema */}
            <div>
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-medium">
                Table:{' '}
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">logs</code>
              </h3>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border">
                    <th className="px-3 py-1.5 text-left text-xs font-medium text-muted-foreground">
                      Column
                    </th>
                    <th className="px-3 py-1.5 text-left text-xs font-medium text-muted-foreground">
                      Type
                    </th>
                    <th className="px-3 py-1.5 text-left text-xs font-medium text-muted-foreground">
                      Description
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {SCHEMA_INFO.map((col) => (
                    <tr key={col.column} className="border-b border-border/50">
                      <td className="px-3 py-1.5 font-mono text-xs">{col.column}</td>
                      <td className="px-3 py-1.5 text-xs text-muted-foreground">{col.type}</td>
                      <td className="px-3 py-1.5 text-xs text-muted-foreground">
                        {col.description}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Example queries */}
            <div>
              <h3 className="mb-2 text-sm font-medium">Example Queries</h3>
              <div className="grid gap-1.5">
                {EXAMPLE_QUERIES.map((example, i) => (
                  <button
                    key={i}
                    onClick={() => handleExampleClick(example.sql)}
                    className="group rounded-md px-3 py-2 text-left transition-colors hover:bg-muted/50"
                  >
                    <span className="text-xs font-medium">{example.label}</span>
                    <pre className="mt-0.5 font-mono text-xs text-muted-foreground transition-colors group-hover:text-foreground">
                      {example.sql}
                    </pre>
                  </button>
                ))}
              </div>
            </div>

            {/* History */}
            {history.length > 0 && (
              <div>
                <h3 className="mb-2 flex items-center gap-1.5 text-sm font-medium">
                  <History className="h-3.5 w-3.5" />
                  Query History
                </h3>
                <div className="grid gap-1">
                  {history.slice(0, 10).map((entry, i) => (
                    <button
                      key={i}
                      onClick={() => handleExampleClick(entry.sql)}
                      className="flex items-center gap-2 rounded-md px-3 py-1.5 text-left transition-colors hover:bg-muted/50"
                    >
                      <span
                        className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${entry.success ? 'bg-green-500' : 'bg-destructive'}`}
                      />
                      <pre className="flex-1 truncate font-mono text-xs text-muted-foreground">
                        {entry.sql}
                      </pre>
                      {entry.rowCount !== undefined && (
                        <span className="flex-shrink-0 text-xs text-muted-foreground">
                          {entry.rowCount} rows
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </ScrollArea>
      ) : null}
    </div>
  );
}
