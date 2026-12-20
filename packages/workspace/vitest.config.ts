import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'workspace',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
    // Keep the 5,000-page git fixture and its disk I/O away from the other packages' timed budgets (#188).
    sequence: { groupOrder: 2 },
  },
});
