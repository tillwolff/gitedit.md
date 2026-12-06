import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'editor',
    environment: 'jsdom',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
  },
});
