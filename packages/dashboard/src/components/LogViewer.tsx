import { useVirtualizer } from '@tanstack/react-virtual';
import { Sun, Moon, Check, Minus } from 'lucide-react';
import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';

import { Breadcrumb, BreadcrumbList, BreadcrumbItem } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { formatLogsForClipboard, downloadLogs, type ExportFormat } from '@/lib/format-logs';
import { filterLogs } from '@/lib/log-filters';

import { useFilterParams } from '../hooks/useFilterParams';
import {
  useNewLogIds,
  useLogViewerShortcuts,
  usePreserveScrollOnPrepend,
  useLoadOlderOnScroll,
} from '../hooks/useLogListEffects';
import { usePolling } from '../hooks/usePolling';
import { useSavedFilters } from '../hooks/useSavedFilters';
import { apiFetch } from '../lib/api';
import { useCanDelete } from '../session/session-context';
import type { JsonObject, LogEntry } from '../types';
import { UserMenu } from './account/UserMenu';
import { CommandPalette } from './CommandPalette';
import { ConfirmDialog } from './ConfirmDialog';
import { ExportDialog } from './ExportDialog';
import { FilterBar } from './FilterBar';
import { LanguageSwitcher } from './LanguageSwitcher';
import { LogDetailSheet } from './LogDetailSheet';
import { LogsEmptyState } from './LogsEmptyState';
import { LogSidebar } from './LogSidebar';
import { ChannelSwitcher, ChannelOptionsMenu, ViewTabs } from './LogViewerHeader';
import { MetricsViewer } from './MetricsViewer';
import { SaveFilterDialog } from './SaveFilterDialog';
import { SqlQueryPanel } from './SqlQueryPanel';
import { TracesViewer } from './TracesViewer';
import { VirtualLogList } from './VirtualLogList';

// Compute level counts from logs in memory
function computeLevelCounts(logs: LogEntry[]) {
  const counts = { all: logs.length, trace: 0, debug: 0, info: 0, warn: 0, error: 0, fatal: 0 };

  for (const log of logs) {
    const label = log.levelLabel;

    counts[label]++;
  }

  return counts;
}

// Compute namespace counts from logs in memory
function computeNamespaceCounts(logs: LogEntry[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const log of logs) {
    const ns = log.namespace || '(none)';
    counts.set(ns, (counts.get(ns) ?? 0) + 1);
  }

  return counts;
}

// Copy of the URL params with `key` set, or removed when `value` is null
function withSearchParam(
  prev: URLSearchParams,
  key: string,
  value: string | null,
): URLSearchParams {
  const next = new URLSearchParams(prev);

  if (value === null) {
    next.delete(key);
  } else {
    next.set(key, value);
  }

  return next;
}

// Saved theme, falling back to the OS preference
function getInitialIsDark(): boolean {
  const saved = localStorage.getItem('theme');

  if (saved) return saved === 'dark';

  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

// IDs of the logs from one ID to another (inclusive, in list order), or null if either is not in the list
function idsBetween(logs: LogEntry[], fromId: string, toId: string): string[] | null {
  const fromIndex = logs.findIndex((log) => log.id === fromId);
  const toIndex = logs.findIndex((log) => log.id === toId);

  if (fromIndex === -1 || toIndex === -1) return null;

  const start = Math.min(fromIndex, toIndex);
  const end = Math.max(fromIndex, toIndex);

  return logs.slice(start, end + 1).map((log) => log.id);
}

function toggleInSet(set: Set<string>, id: string): Set<string> {
  const next = new Set(set);

  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }

  return next;
}

type SelectAllState = 'none' | 'some' | 'all';

function getSelectAllState(logCount: number, selectedCount: number): SelectAllState {
  if (logCount === 0 || selectedCount === 0) return 'none';

  if (selectedCount === logCount) return 'all';

  return 'some';
}

// Validate regex: the error message, or null when valid (or not in regex mode)
function getRegexError(useRegex: boolean, searchQuery: string): string | null {
  if (!useRegex || !searchQuery) return null;

  try {
    new RegExp(searchQuery);

    return null;
  } catch (e) {
    return e instanceof Error ? e.message : 'Invalid regex';
  }
}

// The command palette shows each channel with a connection status
function toPaletteChannels(channels: Array<{ name: string }>) {
  return channels.map((ch) => ({
    id: ch.name,
    name: ch.name,
    isConnected: true,
    isConnecting: false,
  }));
}

async function showDatabaseStats() {
  try {
    const res = await apiFetch('/api/stats');
    const data = await res.json();
    const stats = data.channels;
    toast(`Server Stats`, {
      description: `${stats.channelCount} channels, ${stats.channels?.reduce((sum: number, ch: { logCount: number }) => sum + ch.logCount, 0) || 0} total logs`,
      duration: 5000,
    });
  } catch {
    toast.error('Failed to fetch stats');
  }
}

/**
 * Column headers, with the select-all checkbox
 */
function LogTableHeader({
  selectAllState,
  onSelectAll,
}: {
  selectAllState: SelectAllState;
  onSelectAll: () => void;
}) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <div className="relative z-10 flex items-center border-y border-border bg-background text-xs font-medium tracking-wider text-muted-foreground">
      <div
        className="flex w-10 flex-shrink-0 cursor-pointer items-center justify-center border-r border-border py-2 hover:bg-muted/50"
        onClick={onSelectAll}
      >
        <div
          className={`h-4 w-4 rounded border ${selectAllState !== 'none' ? 'border-primary bg-primary' : 'border-muted-foreground/50'} flex items-center justify-center transition-colors`}
        >
          {selectAllState === 'all' && <Check className="h-3 w-3 text-primary-foreground" />}
          {selectAllState === 'some' && <Minus className="h-3 w-3 text-primary-foreground" />}
        </div>
      </div>
      <div className="flex flex-1 items-center gap-3 px-4 py-2">
        <span className="w-40 flex-shrink-0">{tLogs('drawer.timestamp')}</span>
        <span className="w-16 flex-shrink-0">Level</span>
        <span className="w-28 flex-shrink-0">Namespace</span>
        <span className="w-96 flex-shrink-0">Message</span>
        <span className="flex-1">Data</span>
      </div>
    </div>
  );
}

interface LogViewerProps {
  activeView: 'logs' | 'metrics' | 'traces';
  onViewChange: (view: 'logs' | 'metrics' | 'traces') => void;
}

export function LogViewer({ activeView, onViewChange }: LogViewerProps) {
  const { t, i18n } = useTranslation();
  const { t: tLogs } = useTranslation('logs');
  const { t: tDialogs } = useTranslation('dialogs');
  const { t: tFilters } = useTranslation('filters');

  const canDelete = useCanDelete();

  // Read initial channel and paused state from URL
  const [searchParams, setSearchParams] = useSearchParams();
  const initialChannel = searchParams.get('channel');
  const initialPaused = searchParams.get('paused') === '1';

  // URL params for filters (must be before usePolling so filters are available)
  const {
    levels: levelFilters,
    namespaces: namespaceFilters,
    search: searchQuery,
    caseSensitive,
    useRegex,
    setLevels,
    toggleLevel,
    setNamespaces,
    toggleNamespace,
    setTimeRange,
    setSearch: setSearchQuery,
    setCaseSensitive,
    setUseRegex,
    setAllFilters,
    clearFilters,
    timeRange,
  } = useFilterParams();

  // Server-side filters derived from URL params
  const serverFilters = useMemo(
    () => ({
      levels: levelFilters.length > 0 ? levelFilters : undefined,
      namespaces: namespaceFilters.length > 0 ? namespaceFilters : undefined,
    }),
    [levelFilters, namespaceFilters],
  );

  // Simple polling-based data
  const {
    channels,
    activeChannel,
    setActiveChannel: setActiveChannelRaw,
    deleteChannel,
    logs: allLogs,
    metrics,
    traces,
    isLoading,
    isPaused,
    setIsPaused: setIsPausedRaw,
    clearLogs,
    loadOlderLogs,
    hasMoreOlderLogs,
    isLoadingOlder,
    serverTotal,
    serverLevelCounts,
    serverNamespaceCounts,
  } = usePolling(initialChannel, initialPaused, serverFilters);

  // Sync isPaused to URL
  const setIsPaused = useCallback(
    (paused: boolean) => {
      setIsPausedRaw(paused);
      setSearchParams((prev) => withSearchParam(prev, 'paused', paused ? '1' : null), {
        replace: true,
      });
    },
    [setIsPausedRaw, setSearchParams],
  );

  // Sync activeChannel to URL
  const setActiveChannel = useCallback(
    (name: string) => {
      setActiveChannelRaw(name);
      setSearchParams((prev) => withSearchParam(prev, 'channel', name), { replace: true });
    },
    [setActiveChannelRaw, setSearchParams],
  );

  // Keep URL in sync whenever activeChannel changes (auto-select, addChannel, etc.)
  useEffect(() => {
    if (activeChannel && searchParams.get('channel') !== activeChannel) {
      setSearchParams((prev) => withSearchParam(prev, 'channel', activeChannel), { replace: true });
    }
  }, [activeChannel, searchParams, setSearchParams]);

  // Cache JSON.stringify results across re-renders (same log.data object → same string)
  const dataStringCache = useRef(new WeakMap<JsonObject, string>());

  const getDataString = useCallback((data: JsonObject) => {
    let cached = dataStringCache.current.get(data);

    if (cached === undefined) {
      cached = JSON.stringify(data);
      dataStringCache.current.set(data, cached);
    }

    return cached;
  }, []);

  // Apply client-side filters (level/namespace are server-side, this handles time range + search)
  // Also used as baseFilteredLogs for sidebar counts since the computation is identical
  const logs = useMemo(
    () => filterLogs(allLogs, { timeRange, searchQuery, useRegex, caseSensitive }, getDataString),
    [allLogs, searchQuery, useRegex, caseSensitive, timeRange, getDataString],
  );

  const baseFilteredLogs = logs;

  // Compute counts from base filtered logs (respects time range + search, but not level/namespace)
  const levelCounts = useMemo(() => computeLevelCounts(baseFilteredLogs), [baseFilteredLogs]);

  const namespaceCounts = useMemo(
    () => computeNamespaceCounts(baseFilteredLogs),
    [baseFilteredLogs],
  );

  const availableNamespaces = useMemo(() => Array.from(namespaceCounts.keys()), [namespaceCounts]);

  // Theme state
  const [isDark, setIsDark] = useState(getInitialIsDark);

  // Delete confirmation dialog (clear logs)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);

  // Delete channel confirmation dialog
  const [showDeleteChannelDialog, setShowDeleteChannelDialog] = useState(false);
  const [channelToDelete, setChannelToDelete] = useState<string | null>(null);

  // Save filter dialog
  const [showSaveFilterDialog, setShowSaveFilterDialog] = useState(false);

  // Export dialog state
  const [showExportDialog, setShowExportDialog] = useState(false);

  // Saved filters hook
  const { savedFilters, saveFilter, deleteFilter } = useSavedFilters(activeChannel);

  // Row selection state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(null);
  const selectedIdsRef = useRef(selectedIds);
  const lastSelectedIdRef = useRef(lastSelectedId);
  useEffect(() => {
    selectedIdsRef.current = selectedIds;
  }, [selectedIds]);
  useEffect(() => {
    lastSelectedIdRef.current = lastSelectedId;
  }, [lastSelectedId]);

  // Data drawer state
  const [drawerLog, setDrawerLog] = useState<LogEntry | null>(null);

  // Sidebar visibility state
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);

  // More Options dropdown state
  const [isMoreOptionsOpen, setIsMoreOptionsOpen] = useState(false);

  // SQL mode state
  const [sqlMode, setSqlMode] = useState(false);

  const hasActiveFilters =
    searchQuery.length > 0 ||
    levelFilters.length > 0 ||
    namespaceFilters.length > 0 ||
    timeRange !== 'all';

  // Validate regex
  const regexError = useMemo(() => getRegexError(useRegex, searchQuery), [useRegex, searchQuery]);

  // Handle row selection — uses refs to avoid recreating on every selection change
  const handleRowSelect = useCallback(
    (logId: string, shiftKey: boolean) => {
      // Shift+click: add the range from the last selected row (no-op if either row is gone)
      if (shiftKey && lastSelectedIdRef.current !== null) {
        const range = idsBetween(logs, lastSelectedIdRef.current, logId);

        if (range) setSelectedIds((prev) => new Set([...prev, ...range]));

        return;
      }

      setSelectedIds((prev) => {
        const newSelection = toggleInSet(prev, logId);
        setLastSelectedId(newSelection.has(logId) ? logId : null);

        return newSelection;
      });
    },
    [logs],
  );

  // Handle select all
  const handleSelectAll = useCallback(() => {
    if (logs.length === 0) return;
    setSelectedIds((prev) => {
      if (prev.size > 0) {
        setLastSelectedId(null);

        return new Set();
      }

      setLastSelectedId(logs[logs.length - 1]?.id ?? null);

      return new Set(logs.map((log) => log.id));
    });
  }, [logs]);

  const selectAllState = useMemo(
    () => getSelectAllState(logs.length, selectedIds.size),
    [logs.length, selectedIds.size],
  );

  // Copy selected logs — uses refs to avoid recreating on every selection change
  const copySelectedLogs = useCallback(async () => {
    if (selectedIdsRef.current.size === 0) return;
    const selectedLogs = logs.filter((log) => selectedIdsRef.current.has(log.id));
    const formatted = formatLogsForClipboard(selectedLogs);

    try {
      await navigator.clipboard.writeText(formatted);
      toast.success(tLogs('toast.logsCopied', { count: selectedLogs.length }));
    } catch (err) {
      console.error('Failed to copy logs:', err);
      toast.error(tLogs('toast.copyFailed'));
    }
  }, [logs, tLogs]);

  // Clear selection when filters change
  useEffect(() => {
    setSelectedIds(new Set());
    setLastSelectedId(null);
  }, [levelFilters, namespaceFilters, searchQuery, timeRange]);

  // Scroll container ref
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // Auto-scroll: sticky to bottom until user scrolls up
  const [isAtBottom, setIsAtBottom] = useState(true);
  const prevLogCountRef = useRef(logs.length);

  // Track new log IDs for highlight animation (only for appended logs, not prepended)
  const newLogIds = useNewLogIds(allLogs);

  // Search input ref for Ctrl+F focus
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Combined keyboard shortcuts (Ctrl+C copy, Escape deselect, Ctrl+F search)
  useLogViewerShortcuts({
    searchInputRef,
    selectedIdsRef,
    copySelectedLogs,
    setSelectedIds,
    setLastSelectedId,
  });

  // Virtualization
  const rowVirtualizer = useVirtualizer({
    count: logs.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 28,
    overscan: 20,
    measureElement: (element) => element.getBoundingClientRect().height,
  });

  // Track scroll position to detect if user is at bottom
  useEffect(() => {
    const el = scrollContainerRef.current;

    if (!el) return;

    const handleScroll = () => {
      const threshold = 50;
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
      setIsAtBottom(atBottom);
    };

    el.addEventListener('scroll', handleScroll, { passive: true });

    return () => el.removeEventListener('scroll', handleScroll);
  }, []);

  // Scroll position preservation when older logs are prepended
  usePreserveScrollOnPrepend(scrollContainerRef, logs);

  // Auto-scroll to bottom when new logs arrive (appended) and user is at bottom
  useEffect(() => {
    if (logs.length > prevLogCountRef.current && isAtBottom) {
      // Use requestAnimationFrame to ensure virtualizer has updated
      requestAnimationFrame(() => {
        rowVirtualizer.scrollToIndex(logs.length - 1, { align: 'auto' });
      });
    }

    prevLogCountRef.current = logs.length;
  }, [logs.length, isAtBottom, rowVirtualizer]);

  // Scroll to bottom when initial load completes
  useEffect(() => {
    if (!isLoading && logs.length > 0) {
      requestAnimationFrame(() => {
        rowVirtualizer.scrollToIndex(logs.length - 1, { align: 'auto' });
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading]);

  // Scroll-to-top detection for loading older logs
  useLoadOlderOnScroll(scrollContainerRef, hasMoreOlderLogs, isLoadingOlder, loadOlderLogs);

  // Handle delete confirmation
  const handleConfirmDelete = useCallback(async () => {
    setShowDeleteDialog(false);

    try {
      await clearLogs(activeChannel || undefined);
      toast.success(tLogs('toast.logsDeleted'));
    } catch {
      toast.error(tLogs('toast.logsDeleteFailed'));
    }
  }, [activeChannel, clearLogs, tLogs]);

  // Handle delete channel confirmation
  const handleConfirmDeleteChannel = useCallback(async () => {
    if (!channelToDelete) return;

    try {
      await deleteChannel(channelToDelete);
      setShowDeleteChannelDialog(false);
      setChannelToDelete(null);
      toast.success(tDialogs('deleteChannel.toast'));
    } catch {
      toast.error(tDialogs('deleteChannel.error'));
    }
  }, [channelToDelete, deleteChannel, tDialogs]);

  // Handle saving a filter
  const handleSaveFilter = useCallback(
    (name: string) => {
      saveFilter(name, {
        levels: levelFilters,
        namespaces: namespaceFilters,
        timeRange,
        search: searchQuery,
        caseSensitive,
        useRegex,
      });
      toast.success(tFilters('savedFilters.toast.saved'));
    },
    [
      saveFilter,
      levelFilters,
      namespaceFilters,
      timeRange,
      searchQuery,
      caseSensitive,
      useRegex,
      tFilters,
    ],
  );

  // Handle loading a saved filter
  const handleLoadFilter = useCallback(
    (filter: (typeof savedFilters)[0]) => {
      setAllFilters({
        levels: filter.levels,
        namespaces: filter.namespaces,
        timeRange: filter.timeRange,
        search: filter.search,
        caseSensitive: filter.caseSensitive,
        useRegex: filter.useRegex,
      });
    },
    [setAllFilters],
  );

  // Handle deleting a saved filter
  const handleDeleteFilter = useCallback(
    (filterId: string) => {
      deleteFilter(filterId);
      toast.success(tFilters('savedFilters.toast.deleted'));
    },
    [deleteFilter, tFilters],
  );

  // Handle exporting logs
  const handleExport = useCallback(
    (format: ExportFormat) => {
      if (logs.length === 0 || !activeChannel) {
        toast.error(tFilters('export.toast.noLogs'));

        return;
      }

      downloadLogs(logs, format, activeChannel);
      toast.success(tFilters('export.toast.success'));
    },
    [logs, activeChannel, tFilters],
  );

  // Copy a shareable link to the active channel
  const copyChannelLink = useCallback(() => {
    if (!activeChannel) return;
    const params = new URLSearchParams(window.location.search);
    params.set('channel', activeChannel);
    const link = `${window.location.origin}${window.location.pathname}?${params.toString()}`;
    navigator.clipboard.writeText(link);
    toast.success(tLogs('toast.linkCopied'));
  }, [activeChannel, tLogs]);

  const toggleTheme = () => {
    const next = !isDark;
    document.documentElement.classList.toggle('dark');
    localStorage.setItem('theme', next ? 'dark' : 'light');
    setIsDark(next);
  };

  const requestDeleteChannel = (name: string) => {
    setChannelToDelete(name);
    setShowDeleteChannelDialog(true);
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
    setLastSelectedId(null);
  };

  const openExportDialog = () => {
    if (logs.length === 0) {
      toast.error(tFilters('export.toast.noLogs'));

      return;
    }

    setShowExportDialog(true);
  };

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-screen flex-col">
        {/* Header */}
        <header className="relative z-20 flex items-center justify-between border-b border-border bg-background px-4 py-2.5">
          <Breadcrumb>
            <BreadcrumbList>
              <BreadcrumbItem>
                <span className="font-semibold text-foreground">{t('appName')}</span>
              </BreadcrumbItem>
              {channels.length > 0 && (
                <ChannelSwitcher
                  channels={channels}
                  activeChannel={activeChannel}
                  canDelete={canDelete}
                  onSelectChannel={setActiveChannel}
                  onRequestDeleteChannel={requestDeleteChannel}
                />
              )}
            </BreadcrumbList>
          </Breadcrumb>

          <div className="flex items-center gap-2">
            <LanguageSwitcher />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" onClick={toggleTheme}>
                  {isDark ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('theme.toggleDarkMode')}</TooltipContent>
            </Tooltip>
            <UserMenu />
            {activeChannel && (
              <ChannelOptionsMenu
                activeChannel={activeChannel}
                canDelete={canDelete}
                logCount={logs.length}
                isOpen={isMoreOptionsOpen}
                onOpenChange={setIsMoreOptionsOpen}
                onExport={openExportDialog}
                onCopyLink={copyChannelLink}
                onClearLogs={() => setShowDeleteDialog(true)}
                onDeleteChannel={() => requestDeleteChannel(activeChannel)}
              />
            )}
          </div>
        </header>

        {/* View switcher tabs */}
        <ViewTabs activeView={activeView} onViewChange={onViewChange} />

        {/* Conditionally render views */}
        {activeView === 'metrics' ? (
          <MetricsViewer metrics={metrics} channelName={activeChannel} />
        ) : activeView === 'traces' ? (
          <TracesViewer traces={traces} channelName={activeChannel} />
        ) : (
          /* Main content with sidebar */
          <div className="flex flex-1 overflow-hidden">
            {/* Sidebar */}
            {(logs.length > 0 || hasActiveFilters) && isSidebarOpen && (
              <LogSidebar
                levelFilters={levelFilters}
                toggleLevel={toggleLevel}
                clearLevels={() => setLevels([])}
                levelCounts={levelCounts}
                namespaceFilters={namespaceFilters}
                toggleNamespace={toggleNamespace}
                clearNamespaces={() => setNamespaces([])}
                availableNamespaces={availableNamespaces}
                namespaceCounts={namespaceCounts}
                timeRange={timeRange}
                setTimeRange={setTimeRange}
                loadedCount={allLogs.length}
                serverTotal={serverTotal}
                serverLevelCounts={serverLevelCounts}
                serverNamespaceCounts={serverNamespaceCounts}
              />
            )}

            {/* Log content area */}
            <div className="flex flex-1 flex-col overflow-hidden">
              {/* Filter bar */}
              {(logs.length > 0 || hasActiveFilters || sqlMode) && (
                <FilterBar
                  ref={searchInputRef}
                  searchQuery={searchQuery}
                  setSearchQuery={setSearchQuery}
                  caseSensitive={caseSensitive}
                  setCaseSensitive={setCaseSensitive}
                  useRegex={useRegex}
                  setUseRegex={setUseRegex}
                  regexError={regexError}
                  onClearFilters={clearFilters}
                  levelFilters={levelFilters}
                  namespaceFilters={namespaceFilters}
                  timeRange={timeRange}
                  isPaused={isPaused}
                  onTogglePause={() => setIsPaused(!isPaused)}
                  selectedCount={selectedIds.size}
                  onCopySelected={copySelectedLogs}
                  onClearSelection={clearSelection}
                  savedFilters={savedFilters}
                  onSaveFilter={() => setShowSaveFilterDialog(true)}
                  onLoadFilter={handleLoadFilter}
                  onDeleteFilter={handleDeleteFilter}
                  sqlMode={sqlMode}
                  onToggleSqlMode={() => setSqlMode(!sqlMode)}
                />
              )}

              {/* SQL Query Panel */}
              {sqlMode && <SqlQueryPanel />}

              {/* Log table */}
              {sqlMode ? null : logs.length > 0 ? (
                <>
                  {/* Column headers */}
                  <LogTableHeader selectAllState={selectAllState} onSelectAll={handleSelectAll} />

                  {/* Virtual log list */}
                  <VirtualLogList
                    logs={logs}
                    rowVirtualizer={rowVirtualizer}
                    scrollContainerRef={scrollContainerRef}
                    hasMoreOlderLogs={hasMoreOlderLogs}
                    isLoadingOlder={isLoadingOlder}
                    isAtBottom={isAtBottom}
                    searchQuery={searchQuery}
                    caseSensitive={caseSensitive}
                    useRegex={useRegex}
                    newLogIds={newLogIds}
                    selectedIds={selectedIds}
                    onRowSelect={handleRowSelect}
                    onRowClick={setDrawerLog}
                  />
                </>
              ) : (
                /* Empty state */
                <LogsEmptyState
                  isLoading={isLoading}
                  hasActiveFilters={hasActiveFilters}
                  activeChannel={activeChannel}
                />
              )}
            </div>
          </div>
        )}

        {/* Delete Confirmation Dialog */}
        <ConfirmDialog
          open={showDeleteDialog}
          onOpenChange={setShowDeleteDialog}
          title={tDialogs('deleteConfirmation.title', { channel: activeChannel })}
          description={tDialogs('deleteConfirmation.description')}
          confirmLabel={tDialogs('deleteConfirmation.deleteAll')}
          onConfirm={handleConfirmDelete}
        />

        {/* Delete Channel Confirmation Dialog */}
        <ConfirmDialog
          open={showDeleteChannelDialog}
          onOpenChange={setShowDeleteChannelDialog}
          title={tDialogs('deleteChannel.title', { channel: channelToDelete })}
          description={tDialogs('deleteChannel.description')}
          confirmLabel={tDialogs('deleteChannel.confirm')}
          onConfirm={handleConfirmDeleteChannel}
        />

        {/* Save Filter Dialog */}
        <SaveFilterDialog
          open={showSaveFilterDialog}
          onOpenChange={setShowSaveFilterDialog}
          onSave={handleSaveFilter}
          currentFilters={{
            levels: levelFilters,
            namespaces: namespaceFilters,
            timeRange,
            search: searchQuery,
            caseSensitive,
            useRegex,
          }}
        />

        {/* Export Dialog */}
        <ExportDialog
          open={showExportDialog}
          onOpenChange={setShowExportDialog}
          onExport={handleExport}
          logCount={logs.length}
          channelName={activeChannel || ''}
        />

        {/* Command Palette */}
        <CommandPalette
          channels={toPaletteChannels(channels)}
          activeChannelId={activeChannel}
          onSelectChannel={(id) => setActiveChannel(id)}
          actions={{
            togglePause: () => setIsPaused(!isPaused),
            isPaused,
            toggleTheme,
            isDark,
            switchLanguage: (lang) => i18n.changeLanguage(lang),
            currentLanguage: i18n.language.split('-')[0],
            clearFilters,
            hasActiveFilters:
              levelFilters.length > 0 || namespaceFilters.length > 0 || searchQuery !== '',
            filterByLevel: toggleLevel,
            copyChannelLink,
            hasActiveChannel: !!activeChannel,
            focusSearch: () => searchInputRef.current?.focus(),
            toggleSidebar: () => setIsSidebarOpen(!isSidebarOpen),
            isSidebarOpen,
            clearLogs: canDelete ? () => setShowDeleteDialog(true) : undefined,
            showDatabaseStats,
          }}
        />

        {/* Data Drawer */}
        <LogDetailSheet log={drawerLog} onClose={() => setDrawerLog(null)} />
      </div>
    </TooltipProvider>
  );
}
