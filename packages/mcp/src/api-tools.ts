/**
 * Tools answered by the Abbacchio HTTP API instead of the SQLite file: they
 * need what only the running server computes (run statistics, the browser
 * monitor's rules).
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { requestServer, type ApiTarget } from './server-request.js';
import type { ToolArguments } from './tools.js';

interface ApiTool {
  path: string;
  /** Arguments forwarded as query parameters, under the same name. */
  params: readonly string[];
}

const API_TOOLS = new Map<string, ApiTool>([
  [
    'what_changed',
    {
      path: '/api/changes',
      params: ['windowMinutes', 'baselineDays', 'channel', 'limit'],
    },
  ],
  ['list_versions', { path: '/api/versions', params: ['channel'] }],
  [
    'compare_runs',
    {
      path: '/api/compare',
      params: [
        'source',
        'name',
        'channel',
        'baselineVersion',
        'candidateVersion',
        'baselineChannel',
        'candidateChannel',
        'baselineSince',
        'baselineUntil',
        'candidateSince',
        'candidateUntil',
        'stat',
        'threshold',
        'direction',
        'minSamples',
      ],
    },
  ],
  [
    'monitor_findings',
    {
      path: '/api/monitor/findings',
      params: ['channel', 'windowMinutes', 'highMb', 'spikeMb', 'busyRatio', 'blockMs'],
    },
  ],
]);

export function isApiTool(name: string): boolean {
  return API_TOOLS.has(name);
}

function queryString(tool: ApiTool, args: ToolArguments): string {
  const query = new URLSearchParams();

  for (const param of tool.params) {
    const value = args[param];

    if (value !== undefined && value !== null && value !== '') query.set(param, String(value));
  }

  return query.size > 0 ? `?${query}` : '';
}

async function request(target: ApiTarget, tool: ApiTool, args: ToolArguments): Promise<string> {
  const text = await requestServer(target, `${tool.path}${queryString(tool, args)}`);

  // Parsed only to check it is JSON and to print it indented.
  return JSON.stringify(JSON.parse(text), null, 2);
}

/** Run an API-backed tool call and render the MCP response. */
export async function callApiTool(
  target: ApiTarget,
  name: string,
  args: ToolArguments,
): Promise<CallToolResult> {
  const tool = API_TOOLS.get(name);

  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };

  try {
    return { content: [{ type: 'text', text: await request(target, tool, args) }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    return {
      content: [{ type: 'text', text: `Error executing ${name}: ${message}` }],
      isError: true,
    };
  }
}
