import { useState, useRef, useEffect } from 'react';
import type { RefObject, MutableRefObject, Dispatch, SetStateAction } from 'react';

import type { LogEntry } from '../types';

/**
 * IDs of the logs appended after `prevLastId`, or null when nothing was appended
 * (prevLastId is gone, e.g. trimmed, or it is still the last log)
 */
function appendedIdsSince(allLogs: LogEntry[], prevLastId: string): Set<string> | null {
  const prevIdx = allLogs.findIndex((l) => l.id === prevLastId);

  if (prevIdx === -1 || prevIdx >= allLogs.length - 1) return null;

  const newIds = new Set<string>();

  for (let i = prevIdx + 1; i < allLogs.length; i++) {
    newIds.add(allLogs[i].id);
  }

  return newIds;
}

/**
 * Track new log IDs for highlight animation (only for appended logs, not prepended)
 */
export function useNewLogIds(allLogs: LogEntry[]): Set<string> {
  const [newLogIds, setNewLogIds] = useState<Set<string>>(new Set());
  const prevAllLogsLastIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (allLogs.length === 0) {
      prevAllLogsLastIdRef.current = null;

      return;
    }

    const lastId = allLogs[allLogs.length - 1].id;
    const prevLastId = prevAllLogsLastIdRef.current;

    // Only highlight if the last log changed (i.e., new logs appended at the end)
    const newIds =
      prevLastId && lastId !== prevLastId ? appendedIdsSince(allLogs, prevLastId) : null;

    if (newIds) {
      setNewLogIds(newIds);
      const timer = setTimeout(() => setNewLogIds(new Set()), 2000);
      prevAllLogsLastIdRef.current = lastId;

      return () => clearTimeout(timer);
    }

    prevAllLogsLastIdRef.current = lastId;
  }, [allLogs]);

  return newLogIds;
}

interface LogViewerShortcutsOptions {
  searchInputRef: RefObject<HTMLInputElement>;
  selectedIdsRef: MutableRefObject<Set<string>>;
  copySelectedLogs: () => void;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  setLastSelectedId: Dispatch<SetStateAction<string | null>>;
}

/**
 * Combined keyboard shortcuts (Ctrl+C copy, Escape deselect, Ctrl+F search)
 */
export function useLogViewerShortcuts({
  searchInputRef,
  selectedIdsRef,
  copySelectedLogs,
  setSelectedIds,
  setLastSelectedId,
}: LogViewerShortcutsOptions) {
  const copySelectedLogsRef = useRef(copySelectedLogs);
  useEffect(() => {
    copySelectedLogsRef.current = copySelectedLogs;
  }, [copySelectedLogs]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const withModifier = e.ctrlKey || e.metaKey;

      if (withModifier && e.key === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }

      if (selectedIdsRef.current.size === 0) return;

      if (withModifier && e.key === 'c') {
        e.preventDefault();
        copySelectedLogsRef.current();
      } else if (e.key === 'Escape') {
        setSelectedIds(new Set());
        setLastSelectedId(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => window.removeEventListener('keydown', handleKeyDown);
    // Registered once: everything it reads is a ref or a stable state setter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/**
 * How many logs were prepended: the first log ID changed and the array got longer (0 otherwise)
 */
function prependedCount(
  prevFirstId: string | null,
  currentFirstId: string | undefined,
  prevLen: number,
  len: number,
): number {
  if (!prevFirstId || !currentFirstId || prevFirstId === currentFirstId) return 0;

  return Math.max(len - prevLen, 0);
}

/**
 * Scroll position preservation when older logs are prepended
 */
export function usePreserveScrollOnPrepend(
  scrollContainerRef: RefObject<HTMLDivElement>,
  logs: LogEntry[],
) {
  const prevFirstLogIdRef = useRef<string | null>(null);
  const prevLogLengthRef = useRef(0);

  useEffect(() => {
    const el = scrollContainerRef.current;

    if (!el || logs.length === 0) {
      prevFirstLogIdRef.current = logs[0]?.id ?? null;
      prevLogLengthRef.current = logs.length;

      return;
    }

    const prevFirstId = prevFirstLogIdRef.current;
    const currentFirstId = logs[0]?.id;
    const prevLen = prevLogLengthRef.current;

    const prepended = prependedCount(prevFirstId, currentFirstId, prevLen, logs.length);

    if (prepended > 0) {
      // Adjust scrollTop so the user stays looking at the same row
      requestAnimationFrame(() => {
        el.scrollTop += prepended * 28; // estimateSize
      });
    }

    prevFirstLogIdRef.current = currentFirstId;
    prevLogLengthRef.current = logs.length;
    // scrollContainerRef is a stable ref object, as in the original effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs]);
}

/**
 * Scroll-to-top detection for loading older logs
 */
export function useLoadOlderOnScroll(
  scrollContainerRef: RefObject<HTMLDivElement>,
  hasMoreOlderLogs: boolean,
  isLoadingOlder: boolean,
  loadOlderLogs: () => void,
) {
  const loadOlderTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const el = scrollContainerRef.current;

    if (!el) return;

    const handleScrollForOlder = () => {
      const nearTop = el.scrollTop < 200;

      if (nearTop && hasMoreOlderLogs && !isLoadingOlder) {
        if (!loadOlderTimeoutRef.current) {
          loadOlderTimeoutRef.current = setTimeout(() => {
            loadOlderLogs();
            loadOlderTimeoutRef.current = null;
          }, 150);
        }
      } else if (loadOlderTimeoutRef.current) {
        clearTimeout(loadOlderTimeoutRef.current);
        loadOlderTimeoutRef.current = null;
      }
    };

    el.addEventListener('scroll', handleScrollForOlder, { passive: true });

    return () => {
      el.removeEventListener('scroll', handleScrollForOlder);

      if (loadOlderTimeoutRef.current) {
        clearTimeout(loadOlderTimeoutRef.current);
      }
    };
    // scrollContainerRef is a stable ref object, as in the original effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMoreOlderLogs, isLoadingOlder, loadOlderLogs]);
}
