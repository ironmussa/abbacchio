import type { RefObject } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { LogEntry } from '../types';
import { LogRow } from './LogRow';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Loader2, ArrowDown } from 'lucide-react';

// Loading older logs indicator
function OlderLogsIndicator({ isLoadingOlder }: { isLoadingOlder: boolean }) {
  return (
    <div className="flex items-center justify-center py-2 text-xs text-muted-foreground">
      {isLoadingOlder ? (
        <>
          <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
          Loading older logs...
        </>
      ) : (
        <span className="opacity-50">Scroll up to load more</span>
      )}
    </div>
  );
}

interface VirtualLogListProps {
  logs: LogEntry[];
  rowVirtualizer: Virtualizer<HTMLDivElement, Element>;
  scrollContainerRef: RefObject<HTMLDivElement>;
  hasMoreOlderLogs: boolean;
  isLoadingOlder: boolean;
  isAtBottom: boolean;
  searchQuery: string;
  caseSensitive: boolean;
  useRegex: boolean;
  newLogIds: Set<string>;
  selectedIds: Set<string>;
  onRowSelect: (logId: string, shiftKey: boolean) => void;
  onRowClick: (log: LogEntry) => void;
}

/**
 * Virtualized, scrollable list of log rows with the "load older" hint and the "New logs" jump button.
 * Scroll state (stickiness, pagination, virtualizer) is owned by the caller.
 */
export function VirtualLogList({
  logs,
  rowVirtualizer,
  scrollContainerRef,
  hasMoreOlderLogs,
  isLoadingOlder,
  isAtBottom,
  searchQuery,
  caseSensitive,
  useRegex,
  newLogIds,
  selectedIds,
  onRowSelect,
  onRowClick,
}: VirtualLogListProps) {
  return (
    <div className="flex flex-1 overflow-hidden">
      <div className="flex-1 relative">
        <ScrollArea
          className="h-full"
          viewPortRef={scrollContainerRef}
        >
          {/* Loading older logs indicator */}
          {hasMoreOlderLogs && <OlderLogsIndicator isLoadingOlder={isLoadingOlder} />}
          <div
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative',
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualItem) => {
              const log = logs[virtualItem.index];

              if (!log) return null;

              return (
                <div
                  key={log.id}
                  data-index={virtualItem.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  <LogRow
                    log={log}
                    showChannel={false}
                    searchQuery={searchQuery}
                    caseSensitive={caseSensitive}
                    useRegex={useRegex}
                    isNew={newLogIds.has(log.id)}
                    isSelected={selectedIds.has(log.id)}
                    onSelect={onRowSelect}
                    onDataClick={onRowClick}
                  />
                </div>
              );
            })}
          </div>
        </ScrollArea>
        {/* Scroll to bottom button */}
        {!isAtBottom && (
          <button
            onClick={() => rowVirtualizer.scrollToIndex(logs.length - 1, { align: 'auto' })}
            className="absolute bottom-4 right-4 z-20 flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full bg-primary text-primary-foreground shadow-lg hover:bg-primary/90 transition-all"
          >
            <ArrowDown className="w-3.5 h-3.5" />
            New logs
          </button>
        )}
      </div>
    </div>
  );
}
