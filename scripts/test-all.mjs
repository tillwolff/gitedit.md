// `pnpm test:all` (D-41): every check and test suite the repository has, in one run (`SUITES` in lib/tests.mjs).
// `pnpm ship` runs the same before every deploy, unless they already passed on the commit being deployed.
//
//   pnpm test:all                    every suite; a failing suite does not stop the others, the summary lists them all
//   pnpm test:all --bail             stop at the first failing suite (and the steps running beside it)
//   pnpm test:all --only lint,test   the named suites only (records nothing for pnpm ship)
//   pnpm test:all --serial           one suite after the other, sharing this console (as on a 4-core CI runner)
//
// Without --serial the suites run in phases, several at once (the quick checks with the desktop build; then Vitest, the
// app's and the pages' Playwright suites side by side; the timed benchmarks alone at the end): lib/tests.mjs. Each
// step's output is prefixed with its name and kept in node_modules/.cache/gitedit/test-all/<name>.log.
// GITEDIT_TEST_WORKERS=vitest:8,app:4,pages:2 sets the workers of the side-by-side steps.

import { parseArgs } from 'node:util';
import { seconds, SUITES, testAll } from './lib/tests.mjs';
import { checkNode, runMain } from './lib/run.mjs';

runMain('test:all', async () => {
  const { values } = parseArgs({
    options: { bail: { type: 'boolean', default: false }, only: { type: 'string' }, serial: { type: 'boolean', default: false } },
  });
  const only = values.only ? values.only.split(',').map((name) => name.trim()) : null;
  for (const name of only ?? []) {
    if (!SUITES.some((suite) => suite.name === name)) throw new Error(`Unknown suite ${name}; the suites are ${SUITES.map((s) => s.name).join(', ')}.`);
  }
  await checkNode();
  const started = Date.now();
  const failed = await testAll({ bail: values.bail, only, serial: values.serial });
  if (failed.length > 0) throw new Error(`${failed.join(', ')} failed (${seconds(Date.now() - started)}).`);
  console.log(`\n[test:all] done in ${seconds(Date.now() - started)}`);
});
