import { FileText, Loader2, SearchX } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { CodeBlock } from '@/components/ui/code-block';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

/**
 * Getting-started snippets shown when a channel has no logs yet
 */
function GettingStarted({ activeChannel }: { activeChannel: string | null }) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <div className="w-[625px] px-6 py-8 text-center">
      <FileText className="mx-auto mb-4 h-16 w-16 opacity-50" />
      <p className="text-lg font-medium">{tLogs('empty.noLogs.title')}</p>
      <p className="mb-6 mt-1 text-sm">{tLogs('empty.noLogs.description')}</p>

      <Tabs defaultValue="otlp" className="text-left">
        <TabsList className="w-full">
          <TabsTrigger value="otlp" className="flex-1">
            OTLP (Pino)
          </TabsTrigger>
          <TabsTrigger value="http" className="flex-1">
            HTTP
          </TabsTrigger>
        </TabsList>
        <TabsContent value="otlp" className="mt-2">
          <div className="mb-3 rounded-lg bg-muted/50 p-4">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {tLogs('install')}
            </p>
            <CodeBlock code="npm install pino pino-opentelemetry-transport" language="bash" />
          </div>
          <div className="rounded-lg bg-muted/50 p-4">
            <CodeBlock
              language="javascript"
              code={`import pino from "pino";

const logger = pino({
  transport: {
    target: "pino-opentelemetry-transport",
    options: {
      loggerName: "my-app",
      resourceAttributes: {
        "service.name": "${activeChannel || 'my-app'}",
      },
    },
  },
});

// Set env vars:
// OTEL_EXPORTER_OTLP_ENDPOINT=${window.location.origin}
// OTEL_EXPORTER_OTLP_PROTOCOL=http/json

logger.info("Hello from Pino OTLP!");`}
            />
          </div>
        </TabsContent>
        <TabsContent value="http" className="mt-2">
          <p className="mb-3 text-sm text-muted-foreground">
            {tLogs('empty.welcome.httpDescription')}
          </p>
          <div className="rounded-lg bg-muted/50 p-4">
            <CodeBlock
              language="bash"
              code={`curl -X POST ${window.location.origin}/api/logs \\
  -H "Content-Type: application/json" \\
  -H "X-Channel: ${activeChannel || 'my-app'}" \\
  -d '{"level":30,"msg":"Hello from curl!"}'`}
            />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

interface LogsEmptyStateProps {
  isLoading: boolean;
  hasActiveFilters: boolean;
  activeChannel: string | null;
}

/**
 * Shown in place of the log table: loading spinner, "no matches", or getting started
 */
export function LogsEmptyState({
  isLoading,
  hasActiveFilters,
  activeChannel,
}: LogsEmptyStateProps) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <div className="flex flex-1 flex-col items-center justify-center text-muted-foreground">
      {isLoading ? (
        <>
          <Loader2 className="mb-4 h-16 w-16 animate-spin opacity-50" />
          <p className="text-lg">{tLogs('empty.loading')}</p>
        </>
      ) : hasActiveFilters ? (
        <>
          <SearchX className="mb-4 h-16 w-16 opacity-50" />
          <p className="text-lg font-medium">{tLogs('empty.noMatches.title')}</p>
          <p className="mt-1 text-sm">{tLogs('empty.noMatches.description')}</p>
        </>
      ) : (
        <GettingStarted activeChannel={activeChannel} />
      )}
    </div>
  );
}
