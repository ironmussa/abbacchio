import { useTranslation } from 'react-i18next';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CodeBlock } from '@/components/ui/code-block';
import { FileText, Loader2, SearchX } from 'lucide-react';

/**
 * Getting-started snippets shown when a channel has no logs yet
 */
function GettingStarted({ activeChannel }: { activeChannel: string | null }) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <div className="text-center w-[625px] px-6 py-8">
      <FileText className="w-16 h-16 mb-4 opacity-50 mx-auto" />
      <p className="text-lg font-medium">{tLogs('empty.noLogs.title')}</p>
      <p className="text-sm mt-1 mb-6">{tLogs('empty.noLogs.description')}</p>

      <Tabs defaultValue="otlp" className="text-left">
        <TabsList className="w-full">
          <TabsTrigger value="otlp" className="flex-1">OTLP (Pino)</TabsTrigger>
          <TabsTrigger value="http" className="flex-1">HTTP</TabsTrigger>
        </TabsList>
        <TabsContent value="otlp" className="mt-2">
          <div className="bg-muted/50 rounded-lg p-4 mb-3">
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">{tLogs('install')}</p>
            <CodeBlock code="npm install pino pino-opentelemetry-transport" language="bash" />
          </div>
          <div className="bg-muted/50 rounded-lg p-4">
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
          <p className="text-sm text-muted-foreground mb-3">{tLogs('empty.welcome.httpDescription')}</p>
          <div className="bg-muted/50 rounded-lg p-4">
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
export function LogsEmptyState({ isLoading, hasActiveFilters, activeChannel }: LogsEmptyStateProps) {
  const { t: tLogs } = useTranslation('logs');

  return (
    <div className="flex flex-col items-center justify-center flex-1 text-muted-foreground">
      {isLoading ? (
        <>
          <Loader2 className="w-16 h-16 mb-4 opacity-50 animate-spin" />
          <p className="text-lg">{tLogs('empty.loading')}</p>
        </>
      ) : hasActiveFilters ? (
        <>
          <SearchX className="w-16 h-16 mb-4 opacity-50" />
          <p className="text-lg font-medium">{tLogs('empty.noMatches.title')}</p>
          <p className="text-sm mt-1">{tLogs('empty.noMatches.description')}</p>
        </>
      ) : (
        <GettingStarted activeChannel={activeChannel} />
      )}
    </div>
  );
}
