import { defineConfig } from 'vitest/config';

/**
 * One Vitest run over every package (`pnpm test`). Each package has its own `vitest.config.ts` with a project name,
 * so `pnpm vitest --project <name>` (e.g. `--project text`) or `pnpm --filter @gitedit/<name> test` runs one package.
 * Playwright suites live in apps/e2e and are not part of this run.
 */
export default defineConfig({
  test: {
    projects: ['packages/*/vitest.config.ts', 'apps/*/vitest.config.ts', 'scripts/vitest.config.ts'],
    // Half the cores: many test files spawn git processes of their own, and with one worker per core the forks
    // starved each other (worker start timeouts, 5x slower git integration tests).
    maxWorkers: '50%',
    // Packages with timed benchmarks set `sequence.groupOrder: 1` and run after the rest.
  },
});
