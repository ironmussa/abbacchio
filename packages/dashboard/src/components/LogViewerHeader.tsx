import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  BreadcrumbItem,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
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

interface ChannelSwitcherProps {
  channels: Array<{ name: string }>;
  activeChannel: string | null;
  onSelectChannel: (name: string) => void;
  onRequestDeleteChannel: (name: string) => void;
}

/**
 * Breadcrumb dropdown listing the channels, with a delete button on each non-default one
 */
export function ChannelSwitcher({ channels, activeChannel, onSelectChannel, onRequestDeleteChannel }: ChannelSwitcherProps) {
  return (
    <>
      <BreadcrumbSeparator />
      <BreadcrumbItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="flex items-center gap-1.5 px-2 py-1 -mx-2 -my-1 rounded-md hover:bg-muted transition-colors">
              <Radio className="w-3.5 h-3.5 text-muted-foreground" />
              <span>{activeChannel}</span>
              <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {channels.map((channel) => (
              <DropdownMenuItem
                key={channel.name}
                onClick={() => onSelectChannel(channel.name)}
                className={`${channel.name === activeChannel ? 'bg-accent' : ''} group`}
              >
                <span className="truncate max-w-[200px]">{channel.name}</span>
                <span className="ml-auto flex items-center gap-1">
                  {channel.name === activeChannel ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <span className="w-3.5 h-3.5" />
                  )}
                  {channel.name !== 'default' ? (
                    <button
                      className="p-0.5 rounded opacity-0 group-hover:opacity-100 hover:bg-destructive/10 hover:text-destructive transition-all"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRequestDeleteChannel(channel.name);
                      }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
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
              <MoreVertical className="w-5 h-5" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        {!isOpen && (
          <TooltipContent>{tFilters('tooltips.channelOptions')}</TooltipContent>
        )}
      </Tooltip>
      <DropdownMenuContent align="end" onCloseAutoFocus={(e) => e.preventDefault()}>
        <DropdownMenuItem
          onClick={onExport}
          disabled={logCount === 0}
        >
          <Download className="w-4 h-4 mr-2" />
          {tFilters('export.tooltip')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={onCopyLink}
        >
          <Link className="w-4 h-4 mr-2" />
          {tFilters('tooltips.copyLink')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onClearLogs}>
          <Trash2 className="w-4 h-4 mr-2" />
          {tFilters('tooltips.clearLogs')}
        </DropdownMenuItem>
        {activeChannel !== 'default' && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={onDeleteChannel}
            >
              <Trash2 className="w-4 h-4 mr-2" />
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
export function ViewTabs({ activeView, onViewChange }: { activeView: View; onViewChange: (view: View) => void }) {
  return (
    <div className="flex items-center gap-1 px-4 py-1.5 border-b border-border bg-muted/30">
      {VIEW_TABS.map(({ view, label, Icon }) => (
        <button
          key={view}
          onClick={() => onViewChange(view)}
          className={`flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${activeView === view
            ? 'bg-background text-foreground shadow-sm ring-1 ring-border/50'
            : 'text-muted-foreground hover:text-foreground hover:bg-background/50'
            }`}
        >
          <Icon className="w-3.5 h-3.5" />
          {label}
        </button>
      ))}
    </div>
  );
}
