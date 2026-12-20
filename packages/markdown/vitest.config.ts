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
  },
});
