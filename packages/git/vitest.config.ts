import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'git',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
    // Integration tests spawn real git (about 90 ms per process on Windows) and build fixture repositories.
    // Under a parallel `pnpm test` run git spawns get several times slower: generous limits, the tests stay the same.
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
});
