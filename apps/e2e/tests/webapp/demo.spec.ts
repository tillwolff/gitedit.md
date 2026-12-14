import { browserKeepsFiles, DEMO_START, expect, expectKeepsNoFilesHere, test } from './fixtures';
import { watchProblems } from './problems';

/**
 * The demo (`/demo`, F48) on the real services: the sample repository, made with git at build time, unpacked into
 * storage of the demo's own (apps/web/src/repo/demo.ts). It commits like the app, never reaches a remote, and starts
 * over on every load. Where the browser keeps no files (Playwright's WebKit on Windows, fixtures.ts) the demo runs on the
 * mock services instead, which the other webapp tests cover.
 */

test.beforeEach(async ({ page, browserName }) => {
  await page.goto('/');
  if (await browserKeepsFiles(page)) return;
  expectKeepsNoFilesHere(browserName);
  test.skip(true, 'This browser keeps no files: the demo runs without storage here.');
});

test('the demo commits in the browser, has nowhere to sync, and starts over when it reloads', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/demo#/changes');
  const form = page.getByRole('form', { name: 'Commit' });
  await expect(form).toBeVisible(DEMO_START);
  // The repository's own git config names the author (Maria Keller): no name and email to fill in.
  await expect(form.getByRole('group', { name: 'Your name and email' })).toHaveCount(0);
  await form.getByRole('textbox', { name: 'Commit message' }).fill('Try the demo');
  await form.getByRole('button', { name: /^Commit (all )?\d+ files?$/ }).click();
  await expect(form.getByTestId('commit-done')).toBeVisible({ timeout: 15_000 });

  // Sync goes nowhere, and says so.
  await page.getByRole('button', { name: /Sync now$/ }).click();
  await expect(page.getByText('The demo has nowhere to sync')).toBeVisible();

  // A reload starts over: the changes are back, the commit is gone.
  await page.reload();
  await expect(page.getByRole('form', { name: 'Commit' }).getByRole('button', { name: /^Commit (all )?\d+ files?$/ })).toBeVisible(DEMO_START);
  problems.check();
});

test('two demo tabs have copies of their own', async ({ page, context }) => {
  const problems = watchProblems(page);
  await page.goto('/demo#/changes');
  const commit = page.getByRole('form', { name: 'Commit' });
  await expect(commit).toBeVisible(DEMO_START);
  await commit.getByRole('textbox', { name: 'Commit message' }).fill('Only in the first tab');
  await commit.getByRole('button', { name: /^Commit (all )?\d+ files?$/ }).click();
  await expect(commit.getByTestId('commit-done')).toBeVisible({ timeout: 15_000 });
  const other = await context.newPage();
  await other.goto('/demo#/changes');
  // The second tab still has the changes the first one committed, and may commit them too (no lock between them).
  const form = other.getByRole('form', { name: 'Commit' });
  await expect(form).toBeVisible(DEMO_START);
  await form.getByRole('textbox', { name: 'Commit message' }).fill('Also in the second tab');
  await form.getByRole('button', { name: /^Commit (all )?\d+ files?$/ }).click();
  await expect(form.getByTestId('commit-done')).toBeVisible({ timeout: 15_000 });
  problems.check();
});
