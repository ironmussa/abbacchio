/**
 * `abbacchio monitor heap`: takes a heap snapshot of one tab over the DevTools
 * Protocol (or reads one saved from DevTools), reduces it to a summary, and
 * stores the summary's numbers as metrics so captures can be compared.
 */

import { once } from 'events';
import { createWriteStream } from 'fs';

import type { MonitorPoint } from './chrome-monitor.js';
import { listPageTargets, pageLabel, PageSession, type PageTarget } from './chrome-pages.js';
import type { HeapSnapshotFile, HeapSummary } from './heap-summary.js';

/** How long Chrome may take to build and send a snapshot: a 1 GB one takes minutes. */
export const SNAPSHOT_TIMEOUT_MS = 10 * 60_000;

/**
 * The one tab to capture. With `match`, the tab whose address contains it;
 * without, the only tab there is. More than one candidate is an error that
 * names them, because a snapshot freezes the tab it is taken from.
 */
export function chooseTarget(targets: PageTarget[], match: string | undefined): PageTarget {
  const candidates =
    match === undefined ? targets : targets.filter((target) => target.url.includes(match));

  if (candidates.length === 1 && candidates[0]) return candidates[0];

  const listed = targets.map((target) => `  ${pageLabel(target.url)}`).join('\n');

  if (candidates.length === 0) {
    throw new Error(
      match === undefined
        ? 'the browser has no open tab'
        : `no tab's address contains "${match}". Open tabs:\n${listed}`,
    );
  }

  throw new Error(
    `${candidates.length} tabs match; name one with --page <part of its address>. Open tabs:\n${listed}`,
  );
}

/** Writes a tab's heap snapshot to `path`, returning the tab it came from. */
export async function captureHeapSnapshot(
  port: number,
  match: string | undefined,
  path: string,
): Promise<PageTarget> {
  const target = chooseTarget(await listPageTargets(port), match);
  const session = await PageSession.open(target);
  const file = createWriteStream(path, { encoding: 'utf8' });

  try {
    let failure: Error | undefined;

    file.on('error', (error) => {
      failure = error;
    });

    await session.takeHeapSnapshot((chunk) => file.write(chunk), SNAPSHOT_TIMEOUT_MS);

    if (failure) throw failure;
  } finally {
    session.close();
    file.end();
    await once(file, 'close');
  }

  return target;
}

export async function readHeapSnapshot(path: string): Promise<HeapSnapshotFile> {
  // SAFETY: summarizeHeapSnapshot checks the fields it reads and refuses a file without them.
  const parsed = (await Bun.file(path).json()) as HeapSnapshotFile;

  if (
    !parsed?.snapshot?.meta ||
    !Array.isArray(parsed.nodes) ||
    !Array.isArray(parsed.edges) ||
    !Array.isArray(parsed.strings)
  ) {
    throw new Error(`${path} is not a V8 heap snapshot`);
  }

  return parsed;
}

/**
 * The summary's numbers as metrics. Text taken from the heap (the previews of
 * repeated strings) stays in the printed report: it is the page's own data.
 */
export function heapPoints(summary: HeapSummary, page: string): MonitorPoint[] {
  const points: MonitorPoint[] = [
    {
      name: 'chrome.heap.total_bytes',
      unit: 'By',
      value: summary.totalBytes,
      attributes: { page },
    },
    { name: 'chrome.heap.nodes', unit: '{node}', value: summary.nodeCount, attributes: { page } },
    {
      name: 'chrome.heap.detached_nodes',
      unit: '{node}',
      value: summary.detachedNodes,
      attributes: { page },
    },
    {
      name: 'chrome.heap.array_buffer_bytes',
      unit: 'By',
      value: summary.arrayBuffers.bytes,
      attributes: { page },
    },
    {
      name: 'chrome.heap.large_string_bytes',
      unit: 'By',
      value: summary.largeStrings.bytes,
      attributes: { page },
    },
  ];

  for (const group of summary.byType) {
    points.push({
      name: 'chrome.heap.type_bytes',
      unit: 'By',
      value: group.bytes,
      attributes: { page, type: group.name },
    });
  }

  for (const group of summary.externalStrings) {
    points.push({
      name: 'chrome.heap.external_string_bytes',
      unit: 'By',
      value: group.bytes,
      attributes: { page, kind: group.name },
    });
  }

  return points;
}
