import {
  ChevronDown,
  Radio,
  Check,
  MoreVertical,
  Link,
  Trash2,
  Download,
  Activity,
  GitCommitVertical,
  FileText as LogsIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { BreadcrumbItem, BreadcrumbSeparator } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

interface ChannelSwitcherProps {
  channels: Array<{ name: string }>;
  activeChannel: string | null;
  canDelete: boolean;
  onSelectChannel: (name: string) => void;
  onRequestDeleteChannel: (name: string) => void;
}

/**
 * Breadcrumb dropdown listing the channels, with a delete button on each non-default one
 */
export function ChannelSwitcher({
  channels,
  activeChannel,
  canDelete,
  onSelectChannel,
  onRequestDeleteChannel,
}: ChannelSwitcherProps) {
  return (
    <>
      <BreadcrumbSeparator />
      <BreadcrumbItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="-mx-2 -my-1 flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors hover:bg-muted">
              <Radio className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{activeChannel}</span>
              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {channels.map((channel) => (
              <DropdownMenuItem
                key={channel.name}
                onClick={() => onSelectChannel(channel.name)}
                className={`${channel.name === activeChannel ? 'bg-accent' : ''} group`}
              >
                <span className="max-w-[200px] truncate">{channel.name}</span>
                <span className="ml-auto flex items-center gap-1">
                  {channel.name === activeChannel ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <span className="h-3.5 w-3.5" />
                  )}
                  {canDelete && channel.name !== 'default' ? (
                    <button
                      className="rounded p-0.5 opacity-0 transition-all hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRequestDeleteChannel(channel.name);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  ) : (
                    <span className="w-4.5" />
                  )}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </BreadcrumbItem>
    </>
  );
}

interface ChannelOptionsMenuProps {
  activeChannel: string;
  canDelete: boolean;
  logCount: number;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onExport: () => void;
  onCopyLink: () => void;
  onClearLogs: () => void;
  onDeleteChannel: () => void;
}

/**
 * "More options" menu for the active channel: export, copy link, clear logs, delete channel
 */
export function ChannelOptionsMenu({
  activeChannel,
  canDelete,
  logCount,
  isOpen,
  onOpenChange,
  onExport,
  onCopyLink,
  onClearLogs,
  onDeleteChannel,
}: ChannelOptionsMenuProps) {
  const { t: tDialogs } = useTranslation('dialogs');
  const { t: tFilters } = useTranslation('filters');

  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon">
              <MoreVertical className="h-5 w-5" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        {!isOpen && <TooltipContent>{tFilters('tooltips.channelOptions')}</TooltipContent>}
      </Tooltip>
      <DropdownMenuContent align="end" onCloseAutoFocus={(e) => e.preventDefault()}>
        <DropdownMenuItem onClick={onExport} disabled={logCount === 0}>
          <Download className="mr-2 h-4 w-4" />
          {tFilters('export.tooltip')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onCopyLink}>
          <Link className="mr-2 h-4 w-4" />
          {tFilters('tooltips.copyLink')}
        </DropdownMenuItem>
        {canDelete && (
          <DropdownMenuItem onClick={onClearLogs}>
            <Trash2 className="mr-2 h-4 w-4" />
            {tFilters('tooltips.clearLogs')}
          </DropdownMenuItem>
        )}
        {canDelete && activeChannel !== 'default' && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={onDeleteChannel}
            >
              <Trash2 className="mr-2 h-4 w-4" />
              {tDialogs('deleteChannel.menuItem')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type View = 'logs' | 'metrics' | 'traces';

const VIEW_TABS = [
  { view: 'logs', label: 'Logs', Icon: LogsIcon },
  { view: 'metrics', label: 'Metrics', Icon: Activity },
  { view: 'traces', label: 'Traces', Icon: GitCommitVertical },
] as const;

/**
 * Logs / Metrics / Traces switcher
 */
export function ViewTabs({
  activeView,
  onViewChange,
}: {
  activeView: View;
  onViewChange: (view: View) => void;
}) {
  return (
    <div className="flex items-center gap-1 border-b border-border bg-muted/30 px-4 py-1.5">
      {VIEW_TABS.map(({ view, label, Icon }) => (
        <button
          key={view}
          onClick={() => onViewChange(view)}
          className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
            activeView === view
              ? 'bg-background text-foreground shadow-sm ring-1 ring-border/50'
              : 'text-muted-foreground hover:bg-background/50 hover:text-foreground'
          }`}
        >
          <Icon className="h-3.5 w-3.5" />
          {label}
        </button>
      ))}
    </div>
  );
}
