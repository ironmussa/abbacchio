import { describe, it, expect } from 'bun:test';

import { tokenizeSql } from '../src/lib/sql-tokenizer';

const pairs = (code: string) => tokenizeSql(code).map((t) => [t.type, t.value]);

describe('tokenizeSql', () => {
  it('tokenizes a basic query', () => {
    expect(pairs('SELECT * FROM logs LIMIT 100')).toEqual([
      ['keyword', 'SELECT'],
      ['plain', ' '],
      ['operator', '*'],
      ['plain', ' '],
      ['keyword', 'FROM'],
      ['plain', ' '],
      ['plain', 'logs'],
      ['plain', ' '],
      ['keyword', 'LIMIT'],
      ['plain', ' '],
      ['number', '100'],
    ]);
  });

  it('matches keywords case-insensitively and keeps the original casing', () => {
    expect(pairs('select')).toEqual([['keyword', 'select']]);
  });

  it('treats known functions as functions with or without a parenthesis, before keywords', () => {
    expect(pairs('json_extract(data)')).toEqual([
      ['function', 'json_extract'],
      ['plain', '('],
      ['plain', 'data'],
      ['plain', ')'],
    ]);
    expect(pairs('REPLACE')).toEqual([['function', 'REPLACE']]);
    expect(pairs('time')).toEqual([['function', 'time']]);
  });

  it('reads comments up to the newline, or to the end', () => {
    expect(pairs('-- hi\nSELECT')).toEqual([
      ['comment', '-- hi'],
      ['plain', '\n'],
      ['keyword', 'SELECT'],
    ]);
    expect(pairs('a -- tail')).toEqual([
      ['plain', 'a'],
      ['plain', ' '],
      ['comment', '-- tail'],
    ]);
  });

  it('reads strings with escaped quotes, and unterminated strings to the end', () => {
    expect(pairs("'it''s' x")).toEqual([
      ['string', "'it''s'"],
      ['plain', ' '],
      ['plain', 'x'],
    ]);
    expect(pairs("'open")).toEqual([['string', "'open"]]);
    expect(pairs("''")).toEqual([['string', "''"]]);
  });

  it('only reads numbers at a token boundary', () => {
    expect(pairs('1.5.2')).toEqual([['number', '1.5.2']]);
    expect(pairs('(3,4)')).toEqual([
      ['plain', '('],
      ['number', '3'],
      ['plain', ','],
      ['number', '4'],
      ['plain', ')'],
    ]);
    expect(pairs('x1')).toEqual([['plain', 'x1']]);
    expect(pairs('a.5')).toEqual([
      ['plain', 'a'],
      ['plain', '.'],
      ['plain', '5'],
    ]);
    expect(pairs("'a'5")).toEqual([
      ['string', "'a'"],
      ['plain', '5'],
    ]);
  });

  it('groups comparison operators and keeps other operators single', () => {
    expect(pairs('a>=1')).toEqual([
      ['plain', 'a'],
      ['operator', '>='],
      ['number', '1'],
    ]);
    expect(pairs('!=<>')).toEqual([['operator', '!=<>']]);
    expect(pairs('+=')).toEqual([
      ['operator', '+'],
      ['operator', '='],
    ]);
    expect(pairs('||')).toEqual([
      ['operator', '|'],
      ['operator', '|'],
    ]);
    expect(pairs('-1')).toEqual([
      ['operator', '-'],
      ['number', '1'],
    ]);
    expect(pairs('%&/')).toEqual([
      ['operator', '%'],
      ['operator', '&'],
      ['operator', '/'],
    ]);
  });

  it('emits whitespace and punctuation as single plain characters', () => {
    expect(pairs(' ;\t')).toEqual([
      ['plain', ' '],
      ['plain', ';'],
      ['plain', '\t'],
    ]);
    expect(pairs('')).toEqual([]);
  });

  it('round-trips the input', () => {
    const sql =
      "SELECT msg, json_extract(data, '$.key') as value FROM logs WHERE time > (strftime('%s','now') * 1000 - 3600000) -- c";

    expect(
      tokenizeSql(sql)
        .map((t) => t.value)
        .join(''),
    ).toBe(sql);
  });
});
