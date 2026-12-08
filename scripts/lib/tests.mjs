// Every check and test suite of the repository (D-41), for `pnpm test:all` and `pnpm ship`.

import { testsPassedOn, writeTestStamp } from './release.mjs';
import { gitState, pnpm, stepper } from './run.mjs';

/**
 * Every suite, in the order they run, the quick ones first so a typo fails in seconds, not after the e2e build:
 * format:check (oxfmt), typecheck (tsc per package), lint (oxlint with the layering rules), test (every Vitest
 * project), e2e (builds the desktop app, then Playwright web + electron), the package-level Playwright suites of
 * @gitedit/ui and @gitedit/editor, and e2e:website (the website's smoke test and axe check, apps/e2e/website.config.ts).
 */
export const SUITES = [
  { name: 'format', args: ['format:check'] },
  { name: 'typecheck', args: ['typecheck'] },
  { name: 'lint', args: ['lint'] },
  { name: 'test', args: ['test'] },
  { name: 'e2e', args: ['e2e'] },
  { name: 'e2e:ui', args: ['--filter', '@gitedit/ui', 'e2e'] },
  { name: 'e2e:editor', args: ['--filter', '@gitedit/editor', 'e2e'] },
  { name: 'e2e:website', args: ['e2e:website'] },
];

export const seconds = (ms) => `${Math.round(ms / 1000)} s`;

/**
 * Runs the suites (all, or the names in `only`) and returns the names of those that failed; with `bail` it stops at the
 * first failure. A full, passing run on a clean working tree records the commit, so `pnpm ship` of exactly that
 * commit does not run them again (`node_modules/.cache/gitedit/test-all.json`).
 */
export async function testAll({ bail = false, only = null, tag = 'test:all' } = {}) {
  const step = stepper(tag);
  const suites = only ? SUITES.filter((suite) => only.includes(suite.name)) : SUITES;
  const before = await gitState();
  const results = [];
  for (const suite of suites) {
    step(`${suite.name}: pnpm ${suite.args.join(' ')}`);
    const started = Date.now();
    const ok = await pnpm(suite.args).then(
      () => true,
      () => false,
    );
    results.push({ name: suite.name, ok, ms: Date.now() - started });
    if (!ok && bail) break;
  }
  step('Summary');
  for (const { name, ok, ms } of results) console.log(`[${tag}] ${ok ? 'passed' : 'FAILED'}  ${name} (${seconds(ms)})`);
  const failed = results.filter((result) => !result.ok).map((result) => result.name);
  const after = await gitState();
  if (failed.length === 0 && !only && !before.dirty && !after.dirty && before.commit === after.commit) {
    await writeTestStamp(after.commit);
    console.log(`[${tag}] every suite passed on ${after.short}; pnpm ship of this commit will not run them again.`);
  }
  return failed;
}

/** Runs every suite unless all of them passed on `commit` with a clean working tree; throws when one fails. */
export async function ensureTestsPass({ commit, dirty }, tag) {
  const passedAt = dirty ? null : await testsPassedOn(commit);
  if (passedAt) {
    console.log(`[${tag}] every suite passed on ${commit.slice(0, 7)} at ${passedAt} (pnpm test:all); not running them again.`);
    return;
  }
  const failed = await testAll({ bail: true, tag });
  if (failed.length > 0) throw new Error(`${failed.join(', ')} failed. Fix it, commit and run the command again.`);
}
