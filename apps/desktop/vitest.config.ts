import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'desktop',
    environment: 'node',
    setupFiles: ['../../scripts/vitest-deterministic.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
    // Like packages/git: the host tests run real git (about 90 ms per process on Windows) against fixture repositories.
    // In a full parallel `pnpm test` on Windows their times vary 2-3x between runs of the same commit (host.test 10-24 s
    // in full runs on an otherwise idle PC, measured 2026-12-08 across develop commits), and a test that hits the 5 s
    // default leaves its git work running into the next test. Generous limits; the tests stay the same.
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
