import { useTranslation } from 'react-i18next';
import type { LogEntry } from '../types';
import { LevelBadge } from './ui/CustomBadge';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';
import { InteractiveJsonView } from '@/components/ui/interactive-json-view';

/**
 * Header fields of the log detail drawer
 */
function LogDetailFields({ log }: { log: LogEntry }) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 mt-3 text-sm">
      <span className="text-muted-foreground text-xs self-center">{tLogs('drawer.timestamp')}</span>
      <span className="font-mono text-xs tabular-nums text-foreground self-center">
        {new Date(log.time).toLocaleString()}
      </span>
      <span className="text-muted-foreground text-xs self-center">{tLogs('drawer.level')}</span>
      <div className="self-center"><LevelBadge level={log.levelLabel} /></div>
      {log.namespace && (
        <>
          <span className="text-muted-foreground text-xs self-center">{tLogs('drawer.namespace')}</span>
          <span className="font-mono text-xs text-foreground self-center">
            {log.namespace}
          </span>
        </>
      )}
      <span className="text-muted-foreground text-xs self-start pt-0.5">{tLogs('drawer.message')}</span>
      <SheetDescription className="font-mono text-xs">
        {log.msg}
      </SheetDescription>
    </div>
  );
}

/**
 * Right-side drawer with a log's fields and its data as interactive JSON
 */
export function LogDetailSheet({ log, onClose }: { log: LogEntry | null; onClose: () => void }) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <Sheet open={log !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-[625px] sm:max-w-[625px] flex flex-col bg-background/80 backdrop-blur-xl border-l border-border">
        <SheetHeader>
          <SheetTitle>{tLogs('drawer.title')}</SheetTitle>
          {log && <LogDetailFields log={log} />}
        </SheetHeader>
        <div className="flex-1 overflow-auto mt-4 rounded-lg border border-border/50">
          {log && (
            <InteractiveJsonView data={log.data} />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
