import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'relay',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
