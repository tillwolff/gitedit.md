import { defineProject } from 'vitest/config';

/** The release scripts' own logic (scripts/lib, D-41): channels, versions, branches. */
export default defineProject({
  test: {
    name: 'scripts',
    environment: 'node',
    setupFiles: ['./vitest-deterministic.ts'],
    include: ['test/**/*.test.ts'],
  },
});
