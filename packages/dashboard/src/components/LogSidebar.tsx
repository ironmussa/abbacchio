import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { LevelBadge } from '@/components/ui/CustomBadge';
import {
  Sidebar,
  SidebarHeader,
  SidebarContent,
  SidebarSection,
  SidebarSectionTitle,
} from '@/components/ui/sidebar';

import type { LogLevelLabel, FilterLevels, FilterNamespaces, TimeRange } from '../types';
import { TimeRangeSelect } from './TimeRangeSelect';

interface LevelCounts {
  all: number;
  trace: number;
  debug: number;
  info: number;
  warn: number;
  error: number;
  fatal: number;
}

type NamespaceCounts = Map<string, number>;

interface LogSidebarProps {
  levelFilters: FilterLevels;
  toggleLevel: (level: LogLevelLabel) => void;
  clearLevels: () => void;
  levelCounts: LevelCounts;
  namespaceFilters: FilterNamespaces;
  toggleNamespace: (namespace: string) => void;
  clearNamespaces: () => void;
  availableNamespaces: string[];
  namespaceCounts: NamespaceCounts;
  timeRange: TimeRange;
  setTimeRange: (range: TimeRange) => void;
  loadedCount: number;
  serverTotal: number | null;
  serverLevelCounts: Record<string, number> | null;
  serverNamespaceCounts: Record<string, number> | null;
}

const LEVELS: LogLevelLabel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

function CountDisplay({ loaded, server }: { loaded: number; server?: number }) {
  if (server !== undefined && server > loaded) {
    return (
      <span className="text-xs tabular-nums text-muted-foreground">
        {loaded.toLocaleString()}
        <span className="text-muted-foreground/60"> / {server.toLocaleString()}</span>
      </span>
    );
  }

  return (
    <span className="text-xs tabular-nums text-muted-foreground">{loaded.toLocaleString()}</span>
  );
}

export function LogSidebar({
  levelFilters,
  toggleLevel,
  clearLevels,
  levelCounts,
  namespaceFilters,
  toggleNamespace,
  clearNamespaces,
  availableNamespaces,
  namespaceCounts,
  timeRange,
  setTimeRange,
  loadedCount,
  serverTotal,
  serverLevelCounts,
  serverNamespaceCounts,
}: LogSidebarProps) {
  const { t } = useTranslation('filters');

  const isPartial = serverTotal !== null && serverTotal > loadedCount;

  return (
    <Sidebar>
      <SidebarHeader>
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-semibold">{t('sidebar.title')}</span>
          {isPartial && (
            <span className="text-xs text-muted-foreground">
              {t('sidebar.showing', {
                loaded: loadedCount.toLocaleString(),
                total: serverTotal.toLocaleString(),
              })}
            </span>
          )}
        </div>
      </SidebarHeader>
      <SidebarContent>
        {/* Timeline filter */}
        <SidebarSection>
          <SidebarSectionTitle>{t('sidebar.timeline')}</SidebarSectionTitle>
          <TimeRangeSelect value={timeRange} onChange={setTimeRange} />
        </SidebarSection>

        {/* Level filters */}
        <SidebarSection className="mt-4">
          <div className="flex items-center justify-between">
            <SidebarSectionTitle>{t('sidebar.levels')}</SidebarSectionTitle>
            {levelFilters.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                className="h-5 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                onClick={clearLevels}
              >
                <X className="mr-1 h-3 w-3" />
                {t('sidebar.clear')}
              </Button>
            )}
          </div>
          {LEVELS.map((level) => {
            const count = levelCounts[level];
            const serverCount = isPartial ? serverLevelCounts?.[level] : undefined;
            const isChecked = levelFilters.includes(level);

            return (
              <label
                key={level}
                className="flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-sm hover:bg-muted"
              >
                <span className="flex items-center gap-2">
                  <Checkbox checked={isChecked} onCheckedChange={() => toggleLevel(level)} />
                  <LevelBadge level={level} />
                </span>
                <CountDisplay loaded={count} server={serverCount} />
              </label>
            );
          })}
        </SidebarSection>

        {/* Namespace filters */}
        {availableNamespaces.length > 0 && (
          <SidebarSection className="mt-4">
            <div className="flex items-center justify-between">
              <SidebarSectionTitle>{t('sidebar.namespaces')}</SidebarSectionTitle>
              {namespaceFilters.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-5 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  onClick={clearNamespaces}
                >
                  <X className="mr-1 h-3 w-3" />
                  {t('sidebar.clear')}
                </Button>
              )}
            </div>
            {availableNamespaces.map((namespace) => {
              const isChecked = namespaceFilters.includes(namespace);
              const count = namespaceCounts.get(namespace) ?? 0;
              const serverCount = isPartial ? serverNamespaceCounts?.[namespace] : undefined;

              return (
                <label
                  key={namespace}
                  className="flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                >
                  <span className="flex items-center gap-2">
                    <Checkbox
                      checked={isChecked}
                      onCheckedChange={() => toggleNamespace(namespace)}
                    />
                    <span className="truncate text-sm">{namespace}</span>
                  </span>
                  <CountDisplay loaded={count} server={serverCount} />
                </label>
              );
            })}
          </SidebarSection>
        )}
      </SidebarContent>
    </Sidebar>
  );
}
