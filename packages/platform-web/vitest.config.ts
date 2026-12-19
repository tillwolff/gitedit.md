import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'platform-web',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['test/**/*.test.ts'],
  },
});
