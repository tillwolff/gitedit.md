import { defineConfig } from 'vitest/config';

/**
 * The live AI checks (T13, NFR-13): the AI prompt evaluation against real models, `pnpm test:live-ai`. Not part of
 * `pnpm test` (the root config lists only `vitest.config.ts` files): it needs API keys, costs money and its results
 * depend on the model. Each check skips without its key (`live-ai/README.md`).
 */
export default defineConfig({
  test: {
    name: 'live-ai',
    root: import.meta.dirname,
    environment: 'node',
    include: ['live-ai/**/*.live.test.ts'],
    // Real requests: a scenario with several tool calls takes a minute on a busy provider.
    testTimeout: 300_000,
    hookTimeout: 60_000,
    // A model answers differently from run to run: a scenario passes when one of two attempts passes; the report says
    // which needed the second.
    retry: 1,
    // One scenario at a time per model, so a provider's rate limit is not the thing being tested.
    fileParallelism: false,
  },
});
