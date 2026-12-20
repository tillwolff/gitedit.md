import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'md-bridge',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
  },
});
