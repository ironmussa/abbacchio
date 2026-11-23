/**
 * Escape special regex characters in a string
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build the global regex for a search, or null when nothing can match
 * (invalid regex, or a plain query that doesn't occur in the text)
 */
function buildSearchRegex(
  text: string,
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
): RegExp | null {
  const flags = caseSensitive ? 'g' : 'gi';

  if (useRegex) {
    try {
      return new RegExp(query, flags);
    } catch {
      return null;
    }
  }

  // Quick check if query exists in text (plain text search)
  const textToCheck = caseSensitive ? text : text.toLowerCase();
  const queryToCheck = caseSensitive ? query : query.toLowerCase();

  if (!textToCheck.includes(queryToCheck)) return null;

  return new RegExp(escapeRegex(query), flags);
}

/**
 * Find all non-empty matches and their positions
 */
function findMatches(text: string, regex: RegExp): Array<{ start: number; end: number }> {
  const matches: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    // Skip zero-length matches (e.g., from patterns like "foo|" which match empty string)
    if (match[0].length === 0) {
      regex.lastIndex++;
      continue;
    }

    matches.push({ start: match.index, end: match.index + match[0].length });
  }

  return matches;
}

/**
 * Highlight search matches in text - optimized with fast-path checks
 * Supports both plain text and regex search
 */
export function highlightText(
  text: string,
  query: string,
  caseSensitive = false,
  useRegex = false,
): React.ReactNode {
  // Fast path: no highlighting needed
  if (!query || !text) return text;

  const regex = buildSearchRegex(text, query, caseSensitive, useRegex);

  if (!regex) return text;

  const matches = findMatches(text, regex);

  if (matches.length === 0) return text;

  // Build result with highlighted matches
  const result: React.ReactNode[] = [];
  let lastEnd = 0;

  matches.forEach((m, i) => {
    // Add text before this match
    if (m.start > lastEnd) {
      result.push(text.slice(lastEnd, m.start));
    }

    // Add highlighted match
    result.push(
      <mark key={i} className="search-highlight">
        {text.slice(m.start, m.end)}
      </mark>,
    );
    lastEnd = m.end;
  });

  // Add remaining text after last match
  if (lastEnd < text.length) {
    result.push(text.slice(lastEnd));
  }

  return result;
}
