import { defineConfig } from 'vitest/config';

/** The live spike (D-60): real hosts on the internet, so never part of `pnpm test`. Run: pnpm --filter @gitedit/relay spike:live */
export default defineConfig({
  test: {
    name: 'relay-live',
    environment: 'node',
    root: import.meta.dirname,
    include: ['live.test.ts'],
    testTimeout: 15 * 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
