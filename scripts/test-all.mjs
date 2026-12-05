// `pnpm test:all` (D-41): every check and test suite the repository has, in one run (`SUITES` in lib/tests.mjs).
// `pnpm ship` runs the same before every deploy, unless they already passed on the commit being deployed.
//
//   pnpm test:all                    every suite; a failing suite does not stop the others, the summary lists them all
//   pnpm test:all --bail             stop at the first failing suite
//   pnpm test:all --only lint,test   the named suites only (records nothing for pnpm ship)

import { parseArgs } from 'node:util';
import { seconds, SUITES, testAll } from './lib/tests.mjs';
import { checkNode, runMain } from './lib/run.mjs';

runMain('test:all', async () => {
  const { values } = parseArgs({ options: { bail: { type: 'boolean', default: false }, only: { type: 'string' } } });
  const only = values.only ? values.only.split(',').map((name) => name.trim()) : null;
  for (const name of only ?? []) {
    if (!SUITES.some((suite) => suite.name === name)) throw new Error(`Unknown suite ${name}; the suites are ${SUITES.map((s) => s.name).join(', ')}.`);
  }
  await checkNode();
  const started = Date.now();
  const failed = await testAll({ bail: values.bail, only });
  if (failed.length > 0) throw new Error(`${failed.join(', ')} failed (${seconds(Date.now() - started)}).`);
  console.log(`\n[test:all] done in ${seconds(Date.now() - started)}`);
});
