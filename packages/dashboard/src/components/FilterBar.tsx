import {
  Search,
  X,
  CaseSensitive,
  Pause,
  Play,
  Copy,
  Save,
  Filter,
  Trash2,
  Regex,
  Database,
} from 'lucide-react';
import { forwardRef, memo, useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

import type { SavedFilter } from '../hooks/useSavedFilters';
import type { FilterLevels, FilterNamespaces, TimeRange } from '../types';

interface FilterBarProps {
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  matchCount?: number;
  caseSensitive: boolean;
  setCaseSensitive: (value: boolean) => void;
  useRegex: boolean;
  setUseRegex: (value: boolean) => void;
  regexError?: string | null;
  onClearFilters: () => void;
  levelFilters: FilterLevels;
  namespaceFilters: FilterNamespaces;
  timeRange?: TimeRange;
  // Pause/resume
  isPaused: boolean;
  onTogglePause: () => void;
  // Selection
  selectedCount?: number;
  onCopySelected?: () => void;
  onClearSelection?: () => void;
  // Saved filters
  savedFilters?: SavedFilter[];
  onSaveFilter?: () => void;
  onLoadFilter?: (filter: SavedFilter) => void;
  onDeleteFilter?: (filterId: string) => void;
  // SQL mode
  sqlMode?: boolean;
  onToggleSqlMode?: () => void;
}

function hasActiveFilters(
  searchQuery: string,
  caseSensitive: boolean,
  useRegex: boolean,
  levelFilters: FilterLevels,
  namespaceFilters: FilterNamespaces,
  timeRange: TimeRange,
): boolean {
  return (
    namespaceFilters.length > 0 ||
    searchQuery !== '' ||
    caseSensitive ||
    useRegex ||
    levelFilters.length > 0 ||
    timeRange !== 'all'
  );
}

function regexToggleClass(useRegex: boolean, regexError?: string | null): string {
  if (!useRegex) return 'text-muted-foreground';

  return regexError ? 'bg-destructive/10 text-destructive' : 'bg-primary/10 text-primary';
}

interface ToolbarButtonProps {
  tooltip: React.ReactNode;
  className: string;
  onClick?: () => void;
  children: React.ReactNode;
}

/**
 * Ghost icon button with a tooltip, as used across the filter bar
 */
function ToolbarButton({ tooltip, className, onClick, children }: ToolbarButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" className={className} onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function toggleClass(active: boolean | undefined): string {
  return active ? 'bg-primary/10 text-primary' : 'text-muted-foreground';
}

function PauseButton({
  isPaused,
  onTogglePause,
}: {
  isPaused: boolean;
  onTogglePause: () => void;
}) {
  const { t } = useTranslation('filters');

  return (
    <ToolbarButton
      tooltip={isPaused ? t('tooltips.resume') : t('tooltips.pause')}
      className={`h-9 w-9 ${isPaused ? 'text-yellow-600 dark:text-yellow-400' : 'text-muted-foreground'}`}
      onClick={onTogglePause}
    >
      {isPaused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
    </ToolbarButton>
  );
}

interface RegexToggleProps {
  useRegex: boolean;
  setUseRegex: (value: boolean) => void;
  regexError?: string | null;
}

function RegexToggle({ useRegex, setUseRegex, regexError }: RegexToggleProps) {
  const { t } = useTranslation('filters');

  return (
    <ToolbarButton
      tooltip={
        regexError ? t('tooltips.regexError', { error: regexError }) : t('tooltips.useRegex')
      }
      className={`h-9 w-9 ${regexToggleClass(useRegex, regexError)}`}
      onClick={() => setUseRegex(!useRegex)}
    >
      <Regex className="h-4 w-4" />
    </ToolbarButton>
  );
}

function SqlModeToggle({
  sqlMode,
  onToggleSqlMode,
}: {
  sqlMode?: boolean;
  onToggleSqlMode: () => void;
}) {
  return (
    <ToolbarButton
      tooltip={sqlMode ? 'Switch to search' : 'Switch to SQL'}
      className={`h-9 w-9 ${toggleClass(sqlMode)}`}
      onClick={onToggleSqlMode}
    >
      <Database className="h-4 w-4" />
    </ToolbarButton>
  );
}

interface SearchFieldProps {
  inputRef: React.ForwardedRef<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
  matchCount?: number;
}

function SearchField({ inputRef, value, onChange, matchCount }: SearchFieldProps) {
  const { t } = useTranslation('filters');

  return (
    <div className="relative flex-1">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={inputRef}
        type="text"
        placeholder={t('search.placeholder')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-9 pl-9 pr-3"
      />
      {value && matchCount !== undefined && (
        <span className="absolute right-3 top-1/2 -translate-y-1/2 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
          {t('search.match', { count: matchCount })}
        </span>
      )}
    </div>
  );
}

/**
 * Local search input state, debounced into the URL param to prevent character loss
 */
function useDebouncedSearch(searchQuery: string, setSearchQuery: (query: string) => void) {
  const [localSearch, setLocalSearch] = useState(searchQuery);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();

  // Sync external changes (e.g. clearing filters, loading saved filter) to local state
  useEffect(() => {
    setLocalSearch(searchQuery);
  }, [searchQuery]);

  // Debounce URL param updates
  const handleSearchChange = (value: string) => {
    setLocalSearch(value);

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setSearchQuery(value);
    }, 200);
  };

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  return { localSearch, handleSearchChange };
}

interface SavedFiltersMenuProps {
  savedFilters: SavedFilter[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLoadFilter?: (filter: SavedFilter) => void;
  onRequestDelete: (filter: SavedFilter) => void;
}

function SavedFiltersMenu({
  savedFilters,
  open,
  onOpenChange,
  onLoadFilter,
  onRequestDelete,
}: SavedFiltersMenuProps) {
  const { t } = useTranslation('filters');

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground">
              <Filter className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{t('savedFilters.tooltip')}</TooltipContent>
      </Tooltip>
      <PopoverContent className="w-64 p-0" align="start">
        <Command>
          <CommandInput placeholder={t('savedFilters.searchPlaceholder')} />
          <CommandList>
            <CommandEmpty>{t('savedFilters.noResults')}</CommandEmpty>
            <CommandGroup>
              {savedFilters.map((filter) => (
                <CommandItem
                  key={filter.id}
                  value={filter.name}
                  onSelect={() => {
                    onLoadFilter?.(filter);
                    onOpenChange(false);
                  }}
                  className="group flex cursor-pointer items-center justify-between"
                >
                  <span className="flex-1 truncate">{filter.name}</span>
                  <button
                    type="button"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-all hover:bg-muted hover:text-foreground group-hover:opacity-100"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestDelete(filter);
                    }}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

interface SelectionActionsProps {
  selectedCount: number;
  onCopySelected?: () => void;
  onClearSelection?: () => void;
}

function SelectionActions({
  selectedCount,
  onCopySelected,
  onClearSelection,
}: SelectionActionsProps) {
  const { t } = useTranslation('filters');

  return (
    <div className="flex items-center gap-1">
      <div className="h-6 w-px bg-border" />
      <span className="whitespace-nowrap text-sm text-muted-foreground">
        {t('selection.count', { count: selectedCount })}
      </span>
      <ToolbarButton
        tooltip={t('selection.copy')}
        className="h-8 w-8 text-primary"
        onClick={onCopySelected}
      >
        <Copy className="h-4 w-4" />
      </ToolbarButton>
      <ToolbarButton
        tooltip={t('selection.clear')}
        className="h-8 w-8 text-muted-foreground"
        onClick={onClearSelection}
      >
        <X className="h-4 w-4" />
      </ToolbarButton>
    </div>
  );
}

interface DeleteFilterDialogProps {
  filter: SavedFilter | null;
  onClose: () => void;
  onDeleteFilter?: (filterId: string) => void;
}

function DeleteFilterDialog({ filter, onClose, onDeleteFilter }: DeleteFilterDialogProps) {
  const { t } = useTranslation('filters');
  const { t: tCommon } = useTranslation('common');

  return (
    <AlertDialog open={!!filter} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('savedFilters.deleteConfirm.title')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('savedFilters.deleteConfirm.description', { name: filter?.name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{tCommon('actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => {
              if (filter) {
                onDeleteFilter?.(filter.id);
                onClose();
              }
            }}
          >
            {tCommon('actions.delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export const FilterBar = memo(
  forwardRef<HTMLInputElement, FilterBarProps>(function FilterBar(
    {
      searchQuery,
      setSearchQuery,
      matchCount,
      caseSensitive,
      setCaseSensitive,
      useRegex,
      setUseRegex,
      regexError,
      onClearFilters,
      levelFilters,
      namespaceFilters,
      timeRange = 'all',
      isPaused,
      onTogglePause,
      selectedCount = 0,
      onCopySelected,
      onClearSelection,
      savedFilters = [],
      onSaveFilter,
      onLoadFilter,
      onDeleteFilter,
      sqlMode,
      onToggleSqlMode,
    },
    ref,
  ) {
    const { t } = useTranslation('filters');
    const [savedFiltersOpen, setSavedFiltersOpen] = useState(false);
    const [deleteConfirmFilter, setDeleteConfirmFilter] = useState<SavedFilter | null>(null);

    const hasFilters = hasActiveFilters(
      searchQuery,
      caseSensitive,
      useRegex,
      levelFilters,
      namespaceFilters,
      timeRange,
    );

    // Local state for search input to prevent character loss from URL param sync
    const { localSearch, handleSearchChange } = useDebouncedSearch(searchQuery, setSearchQuery);

    return (
      <div className="relative z-10 flex items-center gap-3 border-b border-border bg-background px-4 py-2">
        {/* Pause/Resume */}
        <PauseButton isPaused={isPaused} onTogglePause={onTogglePause} />

        {/* Divider */}
        <div className="h-6 w-px bg-border" />

        {/* SQL mode toggle */}
        {onToggleSqlMode && <SqlModeToggle sqlMode={sqlMode} onToggleSqlMode={onToggleSqlMode} />}

        {/* Search - hidden in SQL mode since SqlQueryPanel has its own textarea */}
        <div
          className={`relative flex max-w-3xl flex-1 items-center gap-1 transition-all ${sqlMode ? 'hidden' : ''}`}
        >
          <SearchField
            inputRef={ref}
            value={localSearch}
            onChange={handleSearchChange}
            matchCount={matchCount}
          />
          {/* Case sensitive toggle */}
          <ToolbarButton
            tooltip={t('tooltips.matchCase')}
            className={`h-9 w-9 ${toggleClass(caseSensitive)}`}
            onClick={() => setCaseSensitive(!caseSensitive)}
          >
            <CaseSensitive className="h-4 w-4" />
          </ToolbarButton>
          {/* Regex toggle */}
          <RegexToggle useRegex={useRegex} setUseRegex={setUseRegex} regexError={regexError} />
          {/* Clear filters */}
          {hasFilters && (
            <>
              <ToolbarButton
                tooltip={t('tooltips.clearFilters')}
                className="h-9 w-9 text-muted-foreground"
                onClick={onClearFilters}
              >
                <X className="h-4 w-4" />
              </ToolbarButton>
              <div className="h-6 w-px bg-border" />
            </>
          )}
          {/* Saved filters dropdown - only show when there are saved filters */}
          {savedFilters.length > 0 && (
            <SavedFiltersMenu
              savedFilters={savedFilters}
              open={savedFiltersOpen}
              onOpenChange={setSavedFiltersOpen}
              onLoadFilter={onLoadFilter}
              onRequestDelete={setDeleteConfirmFilter}
            />
          )}
          {/* Save filter button - only show when there are active filters */}
          {hasFilters && onSaveFilter && (
            <ToolbarButton
              tooltip={t('savedFilters.save')}
              className="h-9 w-9 text-primary hover:text-primary"
              onClick={onSaveFilter}
            >
              <Save className="h-4 w-4" />
            </ToolbarButton>
          )}
        </div>

        {/* Selection indicator - next to search */}
        {selectedCount > 0 && (
          <SelectionActions
            selectedCount={selectedCount}
            onCopySelected={onCopySelected}
            onClearSelection={onClearSelection}
          />
        )}

        {/* Delete confirmation dialog */}
        <DeleteFilterDialog
          filter={deleteConfirmFilter}
          onClose={() => setDeleteConfirmFilter(null)}
          onDeleteFilter={onDeleteFilter}
        />
      </div>
    );
  }),
);
