import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'web-sandbox',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['test/**/*.test.ts'],
  },
});
