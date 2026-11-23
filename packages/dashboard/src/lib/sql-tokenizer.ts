/**
 * Minimal SQL tokenizer for the SQL panel's syntax highlighting overlay.
 */

export type TokenType =
  | 'keyword'
  | 'function'
  | 'string'
  | 'number'
  | 'operator'
  | 'comment'
  | 'plain';

interface SqlToken {
  type: TokenType;
  value: string;
}

const SQL_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'AS',
  'ORDER',
  'BY',
  'GROUP',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE',
  'TABLE',
  'DROP',
  'ALTER',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'OUTER',
  'ON',
  'UNION',
  'ALL',
  'DISTINCT',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'EXISTS',
  'BETWEEN',
  'LIKE',
  'ASC',
  'DESC',
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'CAST',
  'COALESCE',
  'TRUE',
  'FALSE',
  'WITH',
  'RECURSIVE',
  'EXCEPT',
  'INTERSECT',
  'OVER',
  'PARTITION',
  'WINDOW',
  'ROWS',
  'RANGE',
  'UNBOUNDED',
  'PRECEDING',
  'FOLLOWING',
  'CURRENT',
  'ROW',
  'FILTER',
  'REPLACE',
  'PRAGMA',
  'EXPLAIN',
  'QUERY',
  'PLAN',
]);

const SQL_FUNCTIONS = new Set([
  'json_extract',
  'json_type',
  'json_array',
  'json_object',
  'json_group_array',
  'json_group_object',
  'json_each',
  'json_tree',
  'json_valid',
  'json_quote',
  'strftime',
  'datetime',
  'date',
  'time',
  'julianday',
  'unixepoch',
  'abs',
  'length',
  'lower',
  'upper',
  'trim',
  'ltrim',
  'rtrim',
  'substr',
  'replace',
  'instr',
  'hex',
  'typeof',
  'ifnull',
  'nullif',
  'iif',
  'total',
  'group_concat',
  'random',
  'round',
  'printf',
  'unicode',
  'char',
]);

/** Reads one token starting at `i`, or returns null when it doesn't apply there. */
type TokenScanner = (code: string, i: number) => SqlToken | null;

/** Index just past the run of characters matching `pattern` from `from`. */
function scanWhile(code: string, from: number, pattern: RegExp): number {
  let j = from;

  while (j < code.length && pattern.test(code[j])) j++;

  return j;
}

// Single-line comments
const scanComment: TokenScanner = (code, i) => {
  if (code[i] !== '-' || code[i + 1] !== '-') return null;

  const end = code.indexOf('\n', i);

  return { type: 'comment', value: code.slice(i, end === -1 ? code.length : end) };
};

/** Index just past the string opened at `i`; `''` is an escaped quote, an unclosed string runs to the end. */
function stringEnd(code: string, i: number): number {
  let j = i + 1;

  while (j < code.length) {
    if (code[j] !== "'") {
      j++;
      continue;
    }

    if (code[j + 1] !== "'") return j + 1;

    j += 2;
  }

  return j;
}

// Strings (single-quoted)
const scanString: TokenScanner = (code, i) => {
  if (code[i] !== "'") return null;

  return { type: 'string', value: code.slice(i, stringEnd(code, i)) };
};

// Numbers, only at the start of a token
const scanNumber: TokenScanner = (code, i) => {
  if (!/\d/.test(code[i])) return null;

  if (i > 0 && !/[\s,()=<>!+\-*/]/.test(code[i - 1])) return null;

  return { type: 'number', value: code.slice(i, scanWhile(code, i, /[\d.]/)) };
};

function wordType(word: string): TokenType {
  if (SQL_FUNCTIONS.has(word.toLowerCase())) return 'function';

  if (SQL_KEYWORDS.has(word.toUpperCase())) return 'keyword';

  return 'plain';
}

// Words (keywords, functions, identifiers)
const scanWord: TokenScanner = (code, i) => {
  if (!/[a-zA-Z_]/.test(code[i])) return null;

  const word = code.slice(i, scanWhile(code, i, /[a-zA-Z0-9_]/));

  return { type: wordType(word), value: word };
};

// Operators: comparison characters group together, any other operator stands alone
const scanOperator: TokenScanner = (code, i) => {
  if (!/[=<>!+\-*/%|&]/.test(code[i])) return null;

  const end = Math.max(scanWhile(code, i, /[=<>!]/), i + 1);

  return { type: 'operator', value: code.slice(i, end) };
};

const SCANNERS: TokenScanner[] = [scanComment, scanString, scanNumber, scanWord, scanOperator];

function scanToken(code: string, i: number): SqlToken {
  for (const scan of SCANNERS) {
    const token = scan(code, i);

    if (token) return token;
  }

  // Everything else (whitespace, punctuation)
  return { type: 'plain', value: code[i] };
}

export function tokenizeSql(code: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;

  while (i < code.length) {
    const token = scanToken(code, i);
    tokens.push(token);
    i += token.value.length;
  }

  return tokens;
}
