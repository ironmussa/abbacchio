import { Copy, ChevronDown, ChevronRight } from 'lucide-react';
import { useCallback, useState, memo, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { isJsonContainer, isNumber, isString } from '@/lib/guards';
import type { JsonObject, JsonValue } from '@/types';

interface InteractiveJsonViewProps {
  data: JsonObject;
  /** Maximum number of entries to show before truncating (default: 50) */
  maxEntries?: number;
  /** Maximum depth to render before collapsing (default: 10) */
  maxDepth?: number;
}

// Theme-aware color classes using CSS custom properties
const colorClasses = {
  key: 'text-json-key',
  string: 'text-json-string',
  number: 'text-json-number',
  boolean: 'text-json-boolean',
  null: 'text-json-null',
  bracket: 'text-json-bracket',
  punctuation: 'text-json-punctuation',
  muted: 'text-json-muted',
};

// Default limits for performance
const DEFAULT_MAX_ENTRIES = 50;
const DEFAULT_MAX_DEPTH = 10;

export function InteractiveJsonView({
  data,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxDepth = DEFAULT_MAX_DEPTH,
}: InteractiveJsonViewProps) {
  const { t } = useTranslation('logs');

  const handleCopy = useCallback(
    async (value: string, type: 'key' | 'value') => {
      try {
        await navigator.clipboard.writeText(value);
        toast.success(t(type === 'key' ? 'toast.keyCopied' : 'toast.valueCopied'));
      } catch (err) {
        console.error('Failed to copy:', err);
      }
    },
    [t],
  );

  const handleCopyAll = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
      toast.success(t('toast.dataCopied'));
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  }, [data, t]);

  return (
    <div className="relative">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="absolute right-2 top-2 h-7 w-7 text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={handleCopyAll}
          >
            <Copy className="h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t('tooltips.copyJson')}</TooltipContent>
      </Tooltip>
      <pre
        className="overflow-x-auto rounded p-3 font-mono text-xs"
        style={{ background: 'transparent', margin: 0 }}
      >
        <JsonNode
          value={data}
          onCopy={handleCopy}
          indent={0}
          depth={0}
          maxEntries={maxEntries}
          maxDepth={maxDepth}
        />
      </pre>
    </div>
  );
}

interface JsonNodeProps {
  value: JsonValue;
  onCopy: (value: string, type: 'key' | 'value') => void;
  indent: number;
  depth: number;
  maxEntries: number;
  maxDepth: number;
  isLast?: boolean;
}

type PrimitiveType = 'string' | 'number' | 'boolean' | 'null';

// Memoized primitive value renderer
const PrimitiveValue = memo(function PrimitiveValue({
  value,
  onCopy,
  comma,
  type,
}: {
  value: string | number | boolean | null;
  onCopy: (value: string, type: 'key' | 'value') => void;
  comma: string;
  type: PrimitiveType;
}) {
  const colorClass = colorClasses[type];
  const displayValue = type === 'string' ? `"${value}"` : String(value);
  const copyValue = String(value);

  return (
    <span
      className={`cursor-pointer rounded px-0.5 hover:bg-muted ${colorClass}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onCopy(copyValue, 'value');
      }}
    >
      {displayValue}
      {comma}
    </span>
  );
});

// Expandable array/object shell: toggle bracket, collapsed summary, rows, "show more" line
function JsonCollection({
  open,
  close,
  summary,
  moreLabel,
  isExpanded,
  onToggle,
  hiddenCount,
  onShowAll,
  indentStr,
  comma,
  onClick,
  children,
}: {
  open: string;
  close: string;
  summary: string;
  moreLabel: string;
  isExpanded: boolean;
  onToggle: () => void;
  hiddenCount: number;
  onShowAll: () => void;
  indentStr: string;
  comma: string;
  onClick: (e: MouseEvent<HTMLSpanElement>) => void;
  children: ReactNode;
}) {
  return (
    <span className="cursor-pointer" onClick={onClick}>
      <span
        className={`cursor-pointer rounded hover:bg-muted ${colorClasses.bracket}`}
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
      >
        {isExpanded ? (
          <ChevronDown className="inline h-3 w-3" />
        ) : (
          <ChevronRight className="inline h-3 w-3" />
        )}
        {open}
      </span>
      {!isExpanded ? (
        <span className={colorClasses.muted}>{summary}</span>
      ) : (
        <>
          {'\n'}
          {children}
          {hiddenCount > 0 && (
            <span>
              {indentStr}
              {'  '}
              <span
                className={`cursor-pointer hover:underline ${colorClasses.muted}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onShowAll();
                }}
              >
                ...and {hiddenCount} more {moreLabel} (click to show all)
              </span>
              {'\n'}
            </span>
          )}
          {indentStr}
        </>
      )}
      <span className={colorClasses.bracket}>
        {close}
        {comma}
      </span>
    </span>
  );
}

function primitiveType(value: string | number | boolean | null): PrimitiveType {
  if (value === null) return 'null';

  if (isString(value)) return 'string';

  return isNumber(value) ? 'number' : 'boolean';
}

// Placeholder for a collection beyond the depth limit
function collapsedSummary(value: JsonValue[] | JsonObject): string {
  return Array.isArray(value)
    ? `[...${value.length} items]`
    : `{...${Object.keys(value).length} keys}`;
}

// Empty array/object: click copies the literal
function EmptyCollection({
  text,
  onCopy,
  comma,
}: {
  text: '[]' | '{}';
  onCopy: (value: string, type: 'key' | 'value') => void;
  comma: string;
}) {
  return (
    <span
      className={`cursor-pointer rounded px-0.5 hover:bg-muted ${colorClasses.bracket}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onCopy(text, 'value');
      }}
    >
      {text}
      {comma}
    </span>
  );
}

// Memoized JSON node component
const JsonNode = memo(function JsonNode({
  value,
  onCopy,
  indent,
  depth,
  maxEntries,
  maxDepth,
  isLast = true,
}: JsonNodeProps) {
  const [isExpanded, setIsExpanded] = useState(depth < 3); // Auto-collapse deep nodes
  const [showAll, setShowAll] = useState(false);

  const indentStr = '  '.repeat(indent);
  const comma = isLast ? '' : ',';

  // Primitives
  if (!isJsonContainer(value)) {
    return (
      <PrimitiveValue value={value} onCopy={onCopy} comma={comma} type={primitiveType(value)} />
    );
  }

  // Check depth limit
  if (depth >= maxDepth) {
    return (
      <span
        className={`cursor-pointer rounded px-0.5 hover:bg-muted ${colorClasses.muted}`}
        onClick={() => setIsExpanded(!isExpanded)}
        title="Click to expand (depth limit reached)"
      >
        {collapsedSummary(value)}
        {comma}
      </span>
    );
  }

  // Arrays
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return <EmptyCollection text="[]" onCopy={onCopy} comma={comma} />;
    }

    const displayItems = showAll ? value : value.slice(0, maxEntries);
    const hiddenCount = value.length - displayItems.length;

    return (
      <JsonCollection
        open="["
        close="]"
        summary={`...${value.length} items`}
        moreLabel="items"
        isExpanded={isExpanded}
        onToggle={() => setIsExpanded(!isExpanded)}
        hiddenCount={hiddenCount}
        onShowAll={() => setShowAll(true)}
        indentStr={indentStr}
        comma={comma}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onCopy(JSON.stringify(value, null, 2), 'value');
        }}
      >
        {displayItems.map((item, i) => (
          <span key={i}>
            {indentStr}
            {'  '}
            <JsonNode
              value={item}
              onCopy={onCopy}
              indent={indent + 1}
              depth={depth + 1}
              maxEntries={maxEntries}
              maxDepth={maxDepth}
              isLast={i === displayItems.length - 1 && hiddenCount === 0}
            />
            {'\n'}
          </span>
        ))}
      </JsonCollection>
    );
  }

  // Objects
  const entries = Object.entries(value);

  if (entries.length === 0) {
    return <EmptyCollection text="{}" onCopy={onCopy} comma={comma} />;
  }

  const displayEntries = showAll ? entries : entries.slice(0, maxEntries);
  const hiddenCount = entries.length - displayEntries.length;

  return (
    <JsonCollection
      open="{"
      close="}"
      summary={`...${entries.length} keys`}
      moreLabel="keys"
      isExpanded={isExpanded}
      onToggle={() => setIsExpanded(!isExpanded)}
      hiddenCount={hiddenCount}
      onShowAll={() => setShowAll(true)}
      indentStr={indentStr}
      comma={comma}
      onClick={(e) => {
        if (e.target instanceof Element && e.target.closest('[data-json-key], [data-json-value]')) {
          return;
        }

        e.preventDefault();
        e.stopPropagation();
        onCopy(JSON.stringify(value, null, 2), 'value');
      }}
    >
      {displayEntries.map(([key, val], i) => (
        <span key={key}>
          {indentStr}
          {'  '}
          <span
            data-json-key
            className={`cursor-pointer rounded px-0.5 hover:bg-muted ${colorClasses.key}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onCopy(key, 'key');
            }}
          >
            "{key}"
          </span>
          <span className={colorClasses.punctuation}>: </span>
          <span data-json-value>
            <JsonNode
              value={val}
              onCopy={onCopy}
              indent={indent + 1}
              depth={depth + 1}
              maxEntries={maxEntries}
              maxDepth={maxDepth}
              isLast={i === displayEntries.length - 1 && hiddenCount === 0}
            />
          </span>
          {'\n'}
        </span>
      ))}
    </JsonCollection>
  );
});
