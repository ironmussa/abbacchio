import { describe, it, expect } from 'bun:test';

import { isValidElement, type ReactNode } from 'react';

import { highlightText } from '../src/lib/highlight-text';

interface MarkProps {
  className: string;
  children: string;
}

// Flatten the result to its segments: plain strings and `[mark key, text]` pairs
const segments = (node: ReactNode) => {
  if (!Array.isArray(node)) return node;

  return node.map((part) => {
    if (!isValidElement<MarkProps>(part)) return part;
    const mark = part;
    expect(mark.type).toBe('mark');
    expect(mark.props.className).toBe('search-highlight');

    return [mark.key, mark.props.children];
  });
};

describe('highlightText', () => {
  it('returns the text unchanged when there is no query, text or match', () => {
    expect(highlightText('hello', '')).toBe('hello');
    expect(highlightText('', 'x')).toBe('');
    expect(highlightText('hello', 'xyz')).toBe('hello');
    expect(highlightText('hello', 'xyz', false, true)).toBe('hello');
  });

  it('highlights every plain match case-insensitively by default', () => {
    expect(segments(highlightText('Foo bar foo', 'foo'))).toEqual([
      ['0', 'Foo'],
      ' bar ',
      ['1', 'foo'],
    ]);
  });

  it('respects case sensitivity', () => {
    expect(segments(highlightText('Foo bar foo', 'foo', true))).toEqual(['Foo bar ', ['0', 'foo']]);
    expect(highlightText('Foo', 'foo', true)).toBe('Foo');
  });

  it('escapes regex characters in plain mode', () => {
    expect(segments(highlightText('a.b axb', 'a.b'))).toEqual([['0', 'a.b'], ' axb']);
  });

  it('supports regex queries and skips empty matches', () => {
    expect(segments(highlightText('err 42 ok 7', '\\d+', false, true))).toEqual([
      'err ',
      ['0', '42'],
      ' ok ',
      ['1', '7'],
    ]);
    expect(segments(highlightText('xfoo', 'foo|', false, true))).toEqual(['x', ['0', 'foo']]);
    expect(highlightText('abc', 'z*', false, true)).toBe('abc');
  });

  it('returns the text as-is for an invalid regex', () => {
    expect(highlightText('a(b', '(', false, true)).toBe('a(b');
  });
});
