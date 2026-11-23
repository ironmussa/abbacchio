import { Check, Copy, ShieldCheck } from 'lucide-react';
import { useCallback, memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { highlightText } from '@/lib/highlight-text';

import type { JsonObject, LogEntry } from '../types';
import { LevelBadge, ChannelBadge } from './ui/CustomBadge';

interface LogRowProps {
  log: LogEntry;
  showChannel?: boolean;
  searchQuery?: string;
  caseSensitive?: boolean;
  useRegex?: boolean;
  isNew?: boolean;
  /** Whether this row is selected for copy */
  isSelected?: boolean;
  /** Callback for row selection (receives log ID) */
  onSelect?: (logId: string, shiftKey: boolean) => void;
  /** Callback when clicking on the data column to open drawer */
  onDataClick?: (log: LogEntry) => void;
}

function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);

  const dateStr = date.toLocaleDateString('en-US', {
    month: '2-digit',
    day: '2-digit',
  });

  const time = date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  const ms = String(date.getMilliseconds()).padStart(3, '0');

  return `${dateStr} ${time}.${ms}`;
}

function hasData(data: JsonObject): boolean {
  return Object.keys(data).length > 0;
}

interface CopyableCellProps {
  children: React.ReactNode;
  value: string;
  className?: string;
}

function CopyableCell({ children, value, className = '' }: CopyableCellProps) {
  const { t } = useTranslation(['logs', 'common']);

  const handleCopy = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      navigator.clipboard
        .writeText(value)
        .then(() => {
          toast.success(t('logs:toast.valueCopied'));
        })
        .catch(() => {
          toast.error(t('logs:toast.copyFailed'));
        });
    },
    [value, t],
  );

  return (
    <div className={`group/cell relative flex items-center ${className}`}>
      {children}
      {value && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={handleCopy}
              className="absolute right-0 top-1/2 -translate-y-1/2 rounded p-1 opacity-0 transition-opacity hover:bg-muted group-hover/cell:opacity-100"
            >
              <Copy className="h-3 w-3 text-muted-foreground hover:text-foreground" />
            </button>
          </TooltipTrigger>
          <TooltipContent>{t('common:actions.copy')}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

// JSON color CSS classes (theme-aware via CSS custom properties)
const jsonColorClasses = {
  key: 'text-json-key',
  string: 'text-json-string',
  number: 'text-json-number',
  boolean: 'text-json-boolean',
  null: 'text-json-null',
  bracket: 'text-json-bracket',
};

/**
 * Syntax-highlight a JSON string using theme-aware CSS classes
 */
function syntaxHighlightJson(jsonString: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let ki = 0;
  let m: RegExpExecArray | null;

  // Combined regex for all tokens
  const allTokens =
    /("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false)\b)|(null)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

  while ((m = allTokens.exec(jsonString)) !== null) {
    // Add plain text before this token
    if (m.index > lastIndex) {
      parts.push(jsonString.slice(lastIndex, m.index));
    }

    if (m[1] && m[2]) {
      // Key: string followed by colon
      parts.push(
        <span key={ki++} className={jsonColorClasses.key}>
          {m[1]}
        </span>,
      );
      parts.push(m[2]);
    } else if (m[1]) {
      // String value
      parts.push(
        <span key={ki++} className={jsonColorClasses.string}>
          {m[1]}
        </span>,
      );
    } else if (m[3]) {
      // Boolean
      parts.push(
        <span key={ki++} className={jsonColorClasses.boolean}>
          {m[3]}
        </span>,
      );
    } else if (m[4]) {
      // Null
      parts.push(
        <span key={ki++} className={jsonColorClasses.null}>
          {m[4]}
        </span>,
      );
    } else if (m[5]) {
      // Number
      parts.push(
        <span key={ki++} className={jsonColorClasses.number}>
          {m[5]}
        </span>,
      );
    }

    lastIndex = m.index + m[0].length;
  }

  // Remaining text (closing braces, etc.)
  if (lastIndex < jsonString.length) {
    parts.push(jsonString.slice(lastIndex));
  }

  return parts;
}

/**
 * Highlight search in data (receives pre-computed dataString to avoid JSON.stringify on each render)
 * When no search query, applies JSON syntax highlighting
 */
function highlightData(
  dataString: string,
  query: string,
  caseSensitive = false,
  useRegex = false,
): React.ReactNode {
  // No query: apply syntax highlighting
  if (!query) {
    return syntaxHighlightJson(dataString);
  }

  if (!useRegex) {
    // Check if there's a match (plain text search)
    const dataToCheck = caseSensitive ? dataString : dataString.toLowerCase();
    const queryToCheck = caseSensitive ? query : query.toLowerCase();

    if (!dataToCheck.includes(queryToCheck)) {
      return syntaxHighlightJson(dataString);
    }
  }

  return highlightText(dataString, query, caseSensitive, useRegex);
}

/**
 * Whether a regex search finds a non-empty match in `text` (invalid regex never matches)
 */
function regexMatchesNonEmpty(text: string, query: string, caseSensitive: boolean): boolean {
  try {
    // Don't use 'g' flag for test() to avoid lastIndex issues
    const regex = new RegExp(query, caseSensitive ? '' : 'i');
    const match = regex.exec(text);

    // Only highlight if there's a non-empty match
    return match !== null && match[0].length > 0;
  } catch {
    return false;
  }
}

/**
 * Row styling based on new status and selection
 */
function rowClassName(isNew: boolean, isSelected: boolean): string {
  return [
    'border-b border-border hover:bg-muted/50 transition-colors select-none',
    isNew ? 'animate-highlight' : '',
    isSelected ? 'bg-primary/10' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Source / emitter identity cell, with a verified badge or an "unverified" tooltip
 */
function SourceCell({ log }: { log: LogEntry }) {
  const { t } = useTranslation('logs');
  const label = log.source || log.instanceId;

  if (!label) return null;

  const tooltip = log.sourceVerified
    ? t('source.verified', 'Verified source')
    : t('source.unverified', 'Self-declared (unverified)');

  return (
    <CopyableCell value={log.instanceId || log.source || ''} className="w-full">
      <span className="flex min-w-0 items-center gap-1 truncate text-muted-foreground">
        <Tooltip>
          <TooltipTrigger asChild>
            {log.sourceVerified ? (
              <ShieldCheck className="h-3 w-3 flex-shrink-0 text-green-500" />
            ) : (
              <span className="truncate">{label}</span>
            )}
          </TooltipTrigger>
          <TooltipContent>
            {tooltip}
            {log.instanceId ? ` · ${log.instanceId}` : ''}
          </TooltipContent>
        </Tooltip>
        {log.sourceVerified && <span className="truncate">{label}</span>}
      </span>
    </CopyableCell>
  );
}

export const LogRow = memo(function LogRow({
  log,
  showChannel = false,
  searchQuery = '',
  caseSensitive = false,
  useRegex = false,
  isNew = false,
  isSelected = false,
  onSelect,
  onDataClick,
}: LogRowProps) {
  const showData = hasData(log.data);
  const formattedTime = formatDateTime(log.time);
  const dataString = useMemo(() => JSON.stringify(log.data), [log.data]);

  // Memoize highlighting results to avoid regex operations on every render
  const highlightedMsg = useMemo(
    () => (searchQuery ? highlightText(log.msg, searchQuery, caseSensitive, useRegex) : log.msg),
    [log.msg, searchQuery, caseSensitive, useRegex],
  );

  const highlightedData = useMemo(
    () => highlightData(dataString, searchQuery, caseSensitive, useRegex),
    [dataString, searchQuery, caseSensitive, useRegex],
  );

  // Highlight namespace when regex matches
  const highlightedNamespace = useMemo(
    () =>
      log.namespace && searchQuery
        ? highlightText(log.namespace, searchQuery, caseSensitive, useRegex)
        : log.namespace,
    [log.namespace, searchQuery, caseSensitive, useRegex],
  );

  // Check if level label matches the search (for highlighting the badge)
  const levelMatchesSearch = useMemo(
    () =>
      !!searchQuery && useRegex && regexMatchesNonEmpty(log.levelLabel, searchQuery, caseSensitive),
    [searchQuery, useRegex, caseSensitive, log.levelLabel],
  );

  // Handle clicking on the row content to open drawer
  const handleRowClick = useCallback(() => {
    if (onDataClick) {
      onDataClick(log);
    }
  }, [onDataClick, log]);

  // Handle clicking on the selection area for multi-select
  const handleSelectionClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();

      if (onSelect) {
        onSelect(log.id, e.shiftKey);
      }
    },
    [onSelect, log.id],
  );

  return (
    <div className={rowClassName(isNew, isSelected)}>
      {/* Main row */}
      <div className="flex items-center text-sm">
        {/* Selection area */}
        <div
          className="flex w-10 flex-shrink-0 cursor-pointer items-center justify-center border-r border-border py-1 hover:bg-muted/80"
          onClick={handleSelectionClick}
        >
          <div
            className={`h-4 w-4 rounded border ${isSelected ? 'border-primary bg-primary' : 'border-muted-foreground/50'} flex items-center justify-center transition-colors`}
          >
            {isSelected && <Check className="h-3 w-3 text-primary-foreground" />}
          </div>
        </div>

        {/* Clickable row content */}
        <div
          className="flex flex-1 cursor-pointer items-center gap-3 px-4 py-1"
          onClick={handleRowClick}
        >
          {/* Date/Time */}
          <CopyableCell value={formattedTime} className="w-40 flex-shrink-0">
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {formattedTime}
            </span>
          </CopyableCell>

          {/* Level */}
          <div className="w-16 flex-shrink-0">
            <LevelBadge level={log.levelLabel} highlight={levelMatchesSearch} />
          </div>

          {/* Channel (only shown when multiple channels exist) */}
          {showChannel && (
            <CopyableCell value={log.channel} className="w-24 flex-shrink-0">
              <ChannelBadge channel={log.channel} />
            </CopyableCell>
          )}

          {/* Namespace */}
          <div className="w-28 flex-shrink-0 font-mono text-xs">
            {log.namespace && (
              <CopyableCell value={log.namespace} className="w-full">
                <span className="block truncate text-muted-foreground">{highlightedNamespace}</span>
              </CopyableCell>
            )}
          </div>

          {/* Source / emitter identity */}
          <div className="w-32 flex-shrink-0 font-mono text-xs">
            <SourceCell log={log} />
          </div>

          {/* Message */}
          <div className="w-96 min-w-0 flex-shrink-0 font-mono text-xs text-foreground">
            <CopyableCell value={log.msg} className="w-full">
              <span className="truncate">{highlightedMsg}</span>
            </CopyableCell>
          </div>

          {/* Data column */}
          <div className="min-w-0 flex-1 font-mono text-xs text-muted-foreground">
            {showData && (
              <CopyableCell value={dataString} className="w-full">
                <span className="block truncate">{highlightedData}</span>
              </CopyableCell>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
