import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'markdown',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
    // Run micromark/mdast through Vite so their `development` builds (with devlop assertions) are used: parse()
    // must never throw, including the assertions that only exist in development (the app's dev server uses them).
    server: { deps: { inline: [/[\\/]micromark/, /[\\/]mdast-util-/, /[\\/]devlop[\\/]/] } },
    // Timed benchmarks (NFR-02 to NFR-04): this package runs in a second group, after the packages that spawn git,
    // so the budgets measure the code and not the CPU of a full `pnpm test` (D-32 full-text: 4.6 ms alone, over the
    // 10 ms budget among every package).
    sequence: { groupOrder: 1 },
  },
});
