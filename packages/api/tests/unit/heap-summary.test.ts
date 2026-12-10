import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { Server } from 'bun';

import {
  captureHeapSnapshot,
  chooseTarget,
  heapPoints,
  readHeapSnapshot,
} from '../../src/monitor/heap-capture.js';
import {
  classifyText,
  formatHeapSummary,
  summarizeHeapSnapshot,
  type HeapSnapshotFile,
} from '../../src/monitor/heap-summary.js';

const TYPES = ['hidden', 'object', 'string', 'native', 'code'];

interface TestNode {
  type: string;
  name: string;
  size: number;
  /** Indexes of the nodes this one points at. */
  to?: number[];
  detached?: boolean;
}

/** A snapshot file with the fields and layout V8 writes. */
function snapshot(testNodes: TestNode[]): HeapSnapshotFile {
  const strings: string[] = [];
  const nodes: number[] = [];
  const edges: number[] = [];

  const intern = (text: string) => {
    const at = strings.indexOf(text);

    return at >= 0 ? at : strings.push(text) - 1;
  };

  for (const node of testNodes) {
    nodes.push(
      TYPES.indexOf(node.type),
      intern(node.name),
      nodes.length,
      node.size,
      node.to?.length ?? 0,
      node.detached ? 2 : 1,
    );

    // An edge names its target by the target's offset in `nodes`, 6 fields per node.
    for (const target of node.to ?? []) edges.push(0, 0, target * 6);
  }

  return {
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
        node_types: [TYPES, 'string', 'number', 'number', 'number', 'number'],
        edge_fields: ['type', 'name_or_index', 'to_node'],
      },
    },
    nodes,
    edges,
    strings,
  };
}

const SOURCE =
  'import { render } from "/src/main.tsx";\n//# sourceMappingURL=data:application/json;base64,AAAA';

const TOOL_OUTPUT = `Fetched https://example.test/docs ${'x'.repeat(200)}`;

describe('classifyText', () => {
  it('recognizes what a string holds from how it starts', () => {
    expect(classifyText(SOURCE)).toBe('script source');
    expect(classifyText('"use client"; import { o } from "/node_modules/.vite/deps/x.js";')).toBe(
      'script source',
    );
    expect(classifyText('{"version":3,"sources":["a.ts"],"mappings":"AAAA"}')).toBe('source map');
    expect(classifyText('{"default-file":{"body":"<path/>"}}')).toBe('json');
    expect(classifyText('<span class="hljs-keyword">import</span>')).toBe('markup');
    expect(classifyText('data:image/png;base64,iVBOR')).toBe('data url');
    expect(classifyText(TOOL_OUTPUT)).toBe('other text');
  });
});

describe('summarizeHeapSnapshot', () => {
  const file = snapshot([
    { type: 'object', name: 'FiberNode', size: 100 },
    { type: 'object', name: 'FiberNode', size: 100 },
    { type: 'native', name: 'HTMLDivElement', size: 50, detached: true },
    // A script's text lives outside the heap: the string points at its bytes.
    { type: 'string', name: SOURCE, size: 20, to: [4] },
    { type: 'native', name: 'system / ExternalStringData', size: 200_000 },
    { type: 'object', name: 'SharedArrayBuffer', size: 30, to: [6] },
    { type: 'native', name: 'system / JSArrayBufferData', size: 64_000_000 },
    // The same large text three times, and a different one once.
    { type: 'string', name: TOOL_OUTPUT, size: 40_000 },
    { type: 'string', name: TOOL_OUTPUT, size: 40_000 },
    { type: 'string', name: TOOL_OUTPUT, size: 40_000 },
    { type: 'string', name: 'a short string', size: 30 },
  ]);

  const summary = summarizeHeapSnapshot(file);

  it('adds up the heap and counts detached DOM nodes', () => {
    expect(summary.nodeCount).toBe(11);
    expect(summary.totalBytes).toBe(100 + 100 + 50 + 20 + 200_000 + 30 + 64_000_000 + 120_000 + 30);
    expect(summary.detachedNodes).toBe(1);
  });

  it('groups by type and by constructor, largest first', () => {
    expect(summary.byType[0]).toEqual({
      name: 'native',
      count: 3,
      bytes: 50 + 200_000 + 64_000_000,
    });
    expect(summary.topGroups.find((group) => group.name === 'object: FiberNode')).toEqual({
      name: 'object: FiberNode',
      count: 2,
      bytes: 200,
    });
  });

  it('attributes bytes stored outside the heap to what owns them', () => {
    expect(summary.externalStrings).toEqual([{ name: 'script source', count: 1, bytes: 200_000 }]);
    expect(summary.arrayBuffers).toEqual({ count: 1, bytes: 64_000_000, largestBytes: 64_000_000 });
  });

  it('counts a large string with its outside bytes, and finds the ones held more than once', () => {
    // Three copies of the tool output, and the script source (20 + 200,000 bytes).
    expect(summary.largeStrings).toEqual({ count: 4, bytes: 120_000 + 200_020 });
    expect(summary.repeatedStrings).toHaveLength(1);
    expect(summary.repeatedStrings[0]).toMatchObject({ copies: 3, bytes: 120_000 });
    expect(summary.repeatedStrings[0]?.preview).toStartWith('Fetched https://example.test/docs');
  });

  it('prints the summary with the script text called out', () => {
    const text = formatHeapSummary(summary, 'https://app.test/');

    expect(text).toContain('Heap of https://app.test/');
    expect(text).toContain('0.2 MB  of it is the text of loaded scripts');
    expect(text).toContain('3 copies  Fetched https://example.test/docs');
  });

  it('stores numbers only, never text taken from the heap', () => {
    const points = heapPoints(summary, 'https://app.test/');
    const byName = (name: string) => points.filter((point) => point.name === name);

    expect(byName('chrome.heap.total_bytes')[0]?.value).toBe(summary.totalBytes);
    expect(byName('chrome.heap.detached_nodes')[0]?.value).toBe(1);
    expect(byName('chrome.heap.external_string_bytes')[0]?.attributes).toEqual({
      page: 'https://app.test/',
      kind: 'script source',
    });
    expect(byName('chrome.heap.type_bytes').map((point) => point.attributes.type)).toContain(
      'native',
    );
    expect(JSON.stringify(points)).not.toContain('Fetched');
  });

  it('refuses a file that is not a heap snapshot', () => {
    const broken = snapshot([]);

    broken.snapshot.meta.node_fields = ['type', 'name'];

    expect(() => summarizeHeapSnapshot(broken)).toThrow('not a V8 heap snapshot');
  });
});

describe('chooseTarget', () => {
  const tabs = [
    { id: 'A', url: 'https://localhost:5173/grid?x=1', webSocketDebuggerUrl: 'ws://a' },
    { id: 'B', url: 'https://example.test/docs', webSocketDebuggerUrl: 'ws://b' },
  ];

  it('takes the only tab, or the one the address names', () => {
    expect(chooseTarget([tabs[0]!], undefined).id).toBe('A');
    expect(chooseTarget(tabs, 'example.test').id).toBe('B');
  });

  // A snapshot freezes its tab: never pick one of several by guessing.
  it('refuses to guess between tabs, and lists them without their query', () => {
    expect(() => chooseTarget(tabs, undefined)).toThrow('2 tabs match');
    expect(() => chooseTarget(tabs, 'nothing')).toThrow('https://localhost:5173/grid\n');
    expect(() => chooseTarget([], undefined)).toThrow('no open tab');
  });
});

describe('captureHeapSnapshot', () => {
  let server: Server<undefined> | undefined;
  let dir: string | undefined;

  afterEach(() => {
    server?.stop(true);
    server = undefined;

    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('writes the pieces Chrome sends, in order, to the file', async () => {
    const text = JSON.stringify(snapshot([{ type: 'object', name: 'Thing', size: 8 }]));
    const half = Math.floor(text.length / 2);

    server = Bun.serve({
      port: 0,
      fetch(request, srv) {
        if (new URL(request.url).pathname === '/json/list') {
          return Response.json([
            {
              id: 'T1',
              type: 'page',
              url: 'https://app.test/',
              webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/page`,
            },
          ]);
        }

        return srv.upgrade(request) ? undefined : new Response('not found', { status: 404 });
      },
      websocket: {
        message(socket, raw) {
          const { id, method } = JSON.parse(String(raw));

          if (method === 'HeapProfiler.takeHeapSnapshot') {
            for (const chunk of [text.slice(0, half), text.slice(half)]) {
              socket.send(
                JSON.stringify({ method: 'HeapProfiler.addHeapSnapshotChunk', params: { chunk } }),
              );
            }
          }

          socket.send(JSON.stringify({ id, result: {} }));
        },
      },
    });

    dir = mkdtempSync(join(tmpdir(), 'abbacchio-heap-test-'));
    const path = join(dir, 'tab.heapsnapshot');
    const target = await captureHeapSnapshot(server.port ?? 0, undefined, path);

    expect(target.id).toBe('T1');
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(summarizeHeapSnapshot(await readHeapSnapshot(path)).totalBytes).toBe(8);
  });
});
