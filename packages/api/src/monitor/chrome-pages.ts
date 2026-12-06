/**
 * Reads each tab's counters over the Chrome DevTools Protocol.
 *
 * Needs a browser started with `--remote-debugging-port`. The connection to a
 * tab stays open between readings: Chrome adds up a tab's task, script and
 * layout time only while a client has its Performance domain enabled.
 */

export interface PageTarget {
  id: string;
  url: string;
  webSocketDebuggerUrl: string;
}

interface TargetRow {
  id?: string;
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

/** The tabs a debugging port offers. Workers, extensions and DevTools windows are left out. */
export async function listPageTargets(port: number, signal?: AbortSignal): Promise<PageTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });

  if (!response.ok) throw new Error(`debugging port ${port} answered ${response.status}`);

  // SAFETY: every field of a row is optional and checked below before it is used.
  const rows = (await response.json()) as TargetRow[];
  const targets: PageTarget[] = [];

  for (const row of rows) {
    if (row.type !== 'page' || !row.id || !row.webSocketDebuggerUrl) continue;

    const url = row.url ?? '';

    if (url.startsWith('devtools://') || url.startsWith('chrome-extension://')) continue;

    targets.push({ id: row.id, url, webSocketDebuggerUrl: row.webSocketDebuggerUrl });
  }

  return targets;
}

/** A page's address without its query or fragment, which may carry private values. */
export function pageLabel(url: string): string {
  try {
    const parsed = new URL(url);

    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? `${parsed.origin}${parsed.pathname}`
      : `${parsed.protocol}//`;
  } catch {
    return 'unknown';
  }
}

interface ProtocolReply {
  id?: number;
  method?: string;
  params?: { chunk?: string };
  result?: Record<string, unknown>;
  error?: { message?: string };
}

interface Pending {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const ANIMATION_COUNT = "document.getAnimations().filter((a) => a.playState === 'running').length";

/** One open connection to one tab. */
export class PageSession {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private onSnapshotChunk: ((chunk: string) => void) | undefined;
  closed = false;

  private constructor(
    private readonly socket: WebSocket,
    private readonly timeoutMs: number,
  ) {
    socket.addEventListener('message', (event) => this.receive(String(event.data)));
    socket.addEventListener('close', () => this.fail(new Error('connection closed')));
    socket.addEventListener('error', () => this.fail(new Error('connection error')));
  }

  static async open(target: PageTarget, timeoutMs = 5000): Promise<PageSession> {
    const socket = new WebSocket(target.webSocketDebuggerUrl);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out connecting to the tab')), timeoutMs);

      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('could not connect to the tab'));
      }, { once: true });
    });

    const session = new PageSession(socket, timeoutMs);

    await session.send('Performance.enable');

    return session;
  }

  /**
   * The tab's counters by Chrome's own names (`JSHeapUsedSize`, `Nodes`,
   * `TaskDuration`, `LayoutCount`, …), plus `Animations` when asked for.
   */
  async readCounters(countAnimations: boolean): Promise<Record<string, number>> {
    const counters: Record<string, number> = {};
    const reply = await this.send('Performance.getMetrics');
    // SAFETY: each entry's name and value are checked before they are stored.
    const metrics = (reply.metrics ?? []) as Array<{ name?: string; value?: number }>;

    for (const metric of metrics) {
      if (metric.name && Number.isFinite(metric.value)) counters[metric.name] = Number(metric.value);
    }

    if (countAnimations) {
      const evaluated = await this.send('Runtime.evaluate', { expression: ANIMATION_COUNT, returnByValue: true });
      // SAFETY: the value is checked to be a finite number before it is stored.
      const value = (evaluated.result as { value?: number } | undefined)?.value;

      if (Number.isFinite(value)) counters.Animations = Number(value);
    }

    return counters;
  }

  /**
   * Asks the tab for a snapshot of its JavaScript heap and hands over the
   * pieces of the file as they arrive. The tab is frozen while Chrome builds
   * the snapshot, and a large heap takes minutes, hence the separate timeout.
   */
  async takeHeapSnapshot(onChunk: (chunk: string) => void, timeoutMs: number): Promise<void> {
    this.onSnapshotChunk = onChunk;

    try {
      await this.send('HeapProfiler.enable');
      await this.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, timeoutMs);
    } finally {
      this.onSnapshotChunk = undefined;
    }
  }

  close(): void {
    this.fail(new Error('session closed'));
    this.socket.close();
  }

  private send(
    method: string,
    params: Record<string, string | boolean> = {},
    timeoutMs = this.timeoutMs,
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('session closed'));

    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  private receive(data: string): void {
    // SAFETY: every field of a reply is optional and checked below.
    const reply = JSON.parse(data) as ProtocolReply;

    if (reply.id === undefined) {
      // An event, not an answer. The only one read is a piece of a heap snapshot.
      if (reply.method === 'HeapProfiler.addHeapSnapshotChunk' && reply.params?.chunk !== undefined) {
        this.onSnapshotChunk?.(reply.params.chunk);
      }

      return;
    }

    const waiting = this.pending.get(reply.id);

    if (!waiting) return;

    this.pending.delete(reply.id);
    clearTimeout(waiting.timer);

    if (reply.error) waiting.reject(new Error(reply.error.message ?? 'protocol error'));
    else waiting.resolve(reply.result ?? {});
  }

  private fail(error: Error): void {
    this.closed = true;

    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }

    this.pending.clear();
  }
}
