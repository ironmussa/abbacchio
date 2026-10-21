/** Chromium's non-standard `performance.memory` heap reading. */
export interface ChromePerformanceMemory {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

interface PerformanceWithMemory extends Performance {
  memory?: ChromePerformanceMemory;
}

/** Heap reading from `performance.memory`, or undefined outside Chromium. */
export function getChromeMemory(): ChromePerformanceMemory | undefined {
  if (typeof performance === 'undefined') return undefined;

  // SAFETY: `memory` is declared optional, so this only adds the Chromium field
  // that the DOM typings omit; browsers without it read back undefined.
  return (performance as PerformanceWithMemory).memory;
}
