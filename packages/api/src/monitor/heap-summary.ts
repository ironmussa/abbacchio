/**
 * Reads a V8 heap snapshot (`.heapsnapshot`) and reduces it to what a person
 * asks of one: how big the heap is, what kinds of things fill it, and how much
 * of it is the page's own data as opposed to tooling.
 *
 * Pure: the caller supplies the parsed file.
 */

/** The parts of a `.heapsnapshot` file this reads. */
export interface HeapSnapshotFile {
  snapshot: {
    meta: {
      node_fields: string[];
      node_types: Array<string[] | string>;
      edge_fields: string[];
    };
  };
  nodes: number[];
  edges: number[];
  strings: string[];
}

export interface SizedGroup {
  name: string;
  count: number;
  bytes: number;
}

export interface RepeatedString {
  /** How many separate copies of the same text the heap holds. */
  copies: number;
  /** Bytes of all the copies together. */
  bytes: number;
  /** The start of the text, to recognize it by. */
  preview: string;
}

export interface HeapSummary {
  totalBytes: number;
  nodeCount: number;
  /** DOM nodes no longer in a document but still referenced from JavaScript. */
  detachedNodes: number;
  /** Every node type V8 reports (`native`, `object`, `string`, `code`, …), largest first. */
  byType: SizedGroup[];
  /** The largest groups by constructor or internal name. */
  topGroups: SizedGroup[];
  /**
   * Strings whose bytes live outside the V8 heap, by what they hold. `script
   * source` is the text of loaded scripts: in a development server it carries
   * inline source maps and is large; a production build has far less.
   */
  externalStrings: SizedGroup[];
  arrayBuffers: { count: number; bytes: number; largestBytes: number };
  /** Strings over `LARGE_STRING_BYTES`. */
  largeStrings: { count: number; bytes: number };
  repeatedStrings: RepeatedString[];
}

const LARGE_STRING_BYTES = 20 * 1024;

const EXTERNAL_STRING_DATA = 'system / ExternalStringData';
const ARRAY_BUFFER_DATA = 'system / JSArrayBufferData';
const STRING_TYPES = new Set(['string', 'concatenated string', 'sliced string']);

/** What a string holds, from how it starts. */
export function classifyText(text: string): string {
  const head = text.slice(0, 400);

  if (head.startsWith('{"version":3') || head.includes('"mappings"')) return 'source map';

  if (
    /^\s*(import[\s{*"']|export\s|var\s|const\s|let\s|function[\s(*]|\/\/|\/\*|["']use (strict|client)["']|\(function|!function|\(\(\)\s*=>)/.test(
      head,
    ) ||
    head.includes('import.meta')
  ) {
    return 'script source';
  }

  if (head.startsWith('data:')) return 'data url';

  if (/^\s*[{[]/.test(head)) return 'json';

  if (/^\s*</.test(head)) return 'markup';

  return 'other text';
}

function add(groups: Map<string, SizedGroup>, name: string, bytes: number): void {
  const group = groups.get(name);

  if (group) {
    group.count++;
    group.bytes += bytes;
  } else {
    groups.set(name, { name, count: 1, bytes });
  }
}

function largest(groups: Map<string, SizedGroup>, limit: number): SizedGroup[] {
  return [...groups.values()].sort((a, b) => b.bytes - a.bytes).slice(0, limit);
}

/** Where each field this reads sits in the snapshot's flat node and edge arrays. */
interface SnapshotLayout {
  nodeSize: number;
  edgeSize: number;
  typeAt: number;
  nameAt: number;
  selfSizeAt: number;
  edgeCountAt: number;
  /** Negative when the snapshot does not say which nodes are detached. */
  detachedAt: number;
  toNodeAt: number;
  typeNames: string[];
}

function snapshotLayout(file: HeapSnapshotFile): SnapshotLayout {
  const {
    node_fields: nodeFields,
    node_types: nodeTypes,
    edge_fields: edgeFields,
  } = file.snapshot.meta;

  const layout: SnapshotLayout = {
    nodeSize: nodeFields.length,
    edgeSize: edgeFields.length,
    typeAt: nodeFields.indexOf('type'),
    nameAt: nodeFields.indexOf('name'),
    selfSizeAt: nodeFields.indexOf('self_size'),
    edgeCountAt: nodeFields.indexOf('edge_count'),
    detachedAt: nodeFields.indexOf('detachedness'),
    toNodeAt: edgeFields.indexOf('to_node'),
    typeNames: Array.isArray(nodeTypes[0]) ? nodeTypes[0] : [],
  };

  const required = [
    layout.typeAt,
    layout.nameAt,
    layout.selfSizeAt,
    layout.edgeCountAt,
    layout.toNodeAt,
  ];

  if (required.some((at) => at < 0)) {
    throw new Error('not a V8 heap snapshot: a field this reads is missing');
  }

  return layout;
}

/** What is counted while the nodes are read. */
interface HeapTally {
  summary: HeapSummary;
  byType: Map<string, SizedGroup>;
  byName: Map<string, SizedGroup>;
  external: Map<string, SizedGroup>;
  repeated: Map<string, RepeatedString>;
}

interface HeapNode {
  type: string;
  name: string;
  /** The index of the name in the snapshot's strings. */
  nameIndex: number | undefined;
  bytes: number;
  edgeCount: number;
}

function readNode(file: HeapSnapshotFile, layout: SnapshotLayout, at: number): HeapNode {
  const { nodes, strings } = file;
  const nameIndex = nodes[at + layout.nameAt];

  return {
    type: layout.typeNames[nodes[at + layout.typeAt] ?? -1] ?? 'unknown',
    name: strings[nameIndex ?? -1] ?? '',
    nameIndex,
    bytes: nodes[at + layout.selfSizeAt] ?? 0,
    edgeCount: nodes[at + layout.edgeCountAt] ?? 0,
  };
}

/**
 * A string or buffer's bytes can live in a node of their own, outside the
 * V8 heap: the owner points at it, and the owner's name says what it holds.
 *
 * @returns The bytes of the node's text that live outside the heap.
 */
function tallyOutsideData(
  file: HeapSnapshotFile,
  layout: SnapshotLayout,
  tally: HeapTally,
  node: HeapNode,
  edgeIndex: number,
): number {
  const { nodes, edges, strings } = file;
  const { arrayBuffers } = tally.summary;
  let textBytes = 0;

  for (let e = 0; e < node.edgeCount; e++) {
    const target = edges[edgeIndex + e * layout.edgeSize + layout.toNodeAt] ?? 0;
    const targetName = strings[nodes[target + layout.nameAt] ?? -1];
    const targetBytes = nodes[target + layout.selfSizeAt] ?? 0;

    if (targetName === EXTERNAL_STRING_DATA) {
      add(tally.external, classifyText(node.name), targetBytes);
      textBytes += targetBytes;
    } else if (targetName === ARRAY_BUFFER_DATA) {
      arrayBuffers.count++;
      arrayBuffers.bytes += targetBytes;
      arrayBuffers.largestBytes = Math.max(arrayBuffers.largestBytes, targetBytes);
    }
  }

  return textBytes;
}

function tallyLargeString(tally: HeapTally, node: HeapNode, textBytes: number): void {
  const { largeStrings } = tally.summary;

  largeStrings.count++;
  largeStrings.bytes += textBytes;

  // Two nodes with the same text are two copies. The snapshot stores each
  // text once, so the same index means the same text; it also cuts a long
  // text short, so the size is compared too.
  const key = `${node.nameIndex}:${textBytes}`;
  const seen = tally.repeated.get(key);

  if (seen) {
    seen.copies++;
    seen.bytes += textBytes;
  } else {
    tally.repeated.set(key, {
      copies: 1,
      bytes: textBytes,
      preview: node.name.slice(0, 100).replace(/\s+/g, ' '),
    });
  }
}

/** Counts the node at `at`, whose edges start at `edgeIndex`. Returns how many edges it has. */
function tallyNode(
  file: HeapSnapshotFile,
  layout: SnapshotLayout,
  tally: HeapTally,
  at: number,
  edgeIndex: number,
): number {
  const { summary } = tally;
  const node = readNode(file, layout, at);
  const isString = STRING_TYPES.has(node.type);

  summary.totalBytes += node.bytes;

  // 2 is V8's "detached" state; 1 is attached, 0 unknown.
  if (layout.detachedAt >= 0 && file.nodes[at + layout.detachedAt] === 2) summary.detachedNodes++;

  add(tally.byType, node.type, node.bytes);
  add(
    tally.byName,
    isString ? '(string)' : `${node.type}: ${node.name || '(anonymous)'}`,
    node.bytes,
  );

  const textBytes = node.bytes + tallyOutsideData(file, layout, tally, node, edgeIndex);

  if (isString && textBytes >= LARGE_STRING_BYTES) tallyLargeString(tally, node, textBytes);

  return node.edgeCount;
}

/**
 * @param topLimit How many constructor groups and repeated strings to keep.
 */
export function summarizeHeapSnapshot(file: HeapSnapshotFile, topLimit = 25): HeapSummary {
  const layout = snapshotLayout(file);

  const summary: HeapSummary = {
    totalBytes: 0,
    nodeCount: file.nodes.length / layout.nodeSize,
    detachedNodes: 0,
    byType: [],
    topGroups: [],
    externalStrings: [],
    arrayBuffers: { count: 0, bytes: 0, largestBytes: 0 },
    largeStrings: { count: 0, bytes: 0 },
    repeatedStrings: [],
  };

  const tally: HeapTally = {
    summary,
    byType: new Map(),
    byName: new Map(),
    external: new Map(),
    repeated: new Map(),
  };

  let edgeIndex = 0;

  for (let i = 0; i < file.nodes.length; i += layout.nodeSize) {
    edgeIndex += tallyNode(file, layout, tally, i, edgeIndex) * layout.edgeSize;
  }

  summary.byType = largest(tally.byType, tally.byType.size);
  summary.topGroups = largest(tally.byName, topLimit);
  summary.externalStrings = largest(tally.external, tally.external.size);
  summary.repeatedStrings = [...tally.repeated.values()]
    .filter((entry) => entry.copies > 1)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, topLimit);

  return summary;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(1).padStart(8)} MB`;
}

function rows(groups: SizedGroup[]): string[] {
  // Blink's template names run to hundreds of characters.
  return groups.map(
    (group) =>
      `${megabytes(group.bytes)} ${String(group.count).padStart(9)}  ${group.name.slice(0, 90)}`,
  );
}

/** The summary as the text `abbacchio monitor heap` prints. */
export function formatHeapSummary(summary: HeapSummary, page: string): string {
  const script =
    summary.externalStrings.find((group) => group.name === 'script source')?.bytes ?? 0;

  const lines = [
    `Heap of ${page}`,
    '',
    `${megabytes(summary.totalBytes)}  in ${summary.nodeCount.toLocaleString('en-US')} nodes`,
    `${megabytes(script)}  of it is the text of loaded scripts`,
    `${megabytes(summary.arrayBuffers.bytes)}  in ${summary.arrayBuffers.count} array buffers (largest ${megabytes(summary.arrayBuffers.largestBytes).trim()})`,
    `${megabytes(summary.largeStrings.bytes)}  in ${summary.largeStrings.count} strings over ${LARGE_STRING_BYTES / 1024} KB (script text included)`,
    `${String(summary.detachedNodes).padStart(11)}  detached DOM nodes`,
    '',
    'By type',
    ...rows(summary.byType),
    '',
    'Strings stored outside the heap, by what they hold',
    ...rows(summary.externalStrings),
    '',
    'Largest groups',
    ...rows(summary.topGroups),
  ];

  if (summary.repeatedStrings.length > 0) {
    lines.push('', 'Large strings held more than once');

    for (const entry of summary.repeatedStrings) {
      lines.push(
        `${megabytes(entry.bytes)} ${String(entry.copies).padStart(4)} copies  ${entry.preview}`,
      );
    }
  }

  return lines.join('\n');
}
