import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Test against the shared core's source so tests do not need it built first.
    alias: {
      '@abbacchio/otlp-core': fileURLToPath(new URL('../otlp-core/src/index.ts', import.meta.url)),
    },
  },
});
