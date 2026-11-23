import { useTranslation } from 'react-i18next';

import { InteractiveJsonView } from '@/components/ui/interactive-json-view';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';

import type { LogEntry } from '../types';
import { LevelBadge } from './ui/CustomBadge';

/**
 * Header fields of the log detail drawer
 */
function LogDetailFields({ log }: { log: LogEntry }) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <div className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-sm">
      <span className="self-center text-xs text-muted-foreground">{tLogs('drawer.timestamp')}</span>
      <span className="self-center font-mono text-xs tabular-nums text-foreground">
        {new Date(log.time).toLocaleString()}
      </span>
      <span className="self-center text-xs text-muted-foreground">{tLogs('drawer.level')}</span>
      <div className="self-center">
        <LevelBadge level={log.levelLabel} />
      </div>
      {log.namespace && (
        <>
          <span className="self-center text-xs text-muted-foreground">
            {tLogs('drawer.namespace')}
          </span>
          <span className="self-center font-mono text-xs text-foreground">{log.namespace}</span>
        </>
      )}
      <span className="self-start pt-0.5 text-xs text-muted-foreground">
        {tLogs('drawer.message')}
      </span>
      <SheetDescription className="font-mono text-xs">{log.msg}</SheetDescription>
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
      <SheetContent
        side="right"
        className="flex w-[625px] flex-col border-l border-border bg-background/80 backdrop-blur-xl sm:max-w-[625px]"
      >
        <SheetHeader>
          <SheetTitle>{tLogs('drawer.title')}</SheetTitle>
          {log && <LogDetailFields log={log} />}
        </SheetHeader>
        <div className="mt-4 flex-1 overflow-auto rounded-lg border border-border/50">
          {log && <InteractiveJsonView data={log.data} />}
        </div>
      </SheetContent>
    </Sheet>
  );
}
