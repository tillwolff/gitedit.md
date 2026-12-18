import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { PAGES_REPO_PATH } from './git-host.setup';
import { watchProblems } from './problems';

/**
 * The local folder mode (experimental, Chromium only; F59, D-61) in a real Chromium under the enforced CSP (the
 * Chromium project only, `webapp.config.ts`; `smoke.spec.ts` checks that other browsers do not offer it): Open local
 * folder… opens a folder in place, to edit and commit there. Playwright cannot answer the browser's folder picker (it cancels
 * `showDirectoryPicker` once it intercepts file choosers), so it is replaced by one that hands back a folder of the
 * origin's own storage: a repository downloaded first with Open repository, which is the same kind of
 * `FileSystemDirectoryHandle` (kept in IndexedDB, permission asked, watched with `FileSystemObserver`) as a folder of
 * the computer.
 *
 * That repository holds pages and assets only (`acme/pages.git`), so the download checks out every file, as git does in
 * a folder of the computer. A download of a repository with code leaves the code on the git host and marks it
 * skip-worktree in the index, and a folder with such a file keeps git read-only (`localGitWriteBlocker`; the review
 * of the round 3 fixes): it would not stand in for a folder git made.
 */

const REPO_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/${PAGES_REPO_PATH}`;

/** The stand-in picker, then a repository downloaded into the browser, then Open local folder… on the start page. */
async function openLocalFolder(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { showDirectoryPicker: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker = async () => {
      const repos = await (await navigator.storage.getDirectory()).getDirectoryHandle('repos');
      for await (const handle of (repos as unknown as { values(): AsyncIterable<FileSystemHandle> }).values())
        if (handle.kind === 'directory') return handle as FileSystemDirectoryHandle;
      throw new DOMException('No folder', 'AbortError');
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await dialog.getByRole('textbox', { name: 'Repository address' }).fill(REPO_URL);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });

  await page.goto('/');
  const button = page.getByRole('button', { name: /Open local folder…/ });
  await expect(button).toContainText('Experimental');
  await button.click();
  // A folder without GitEdit's settings asks where the docs live, as on the desktop.
  await page.getByRole('button', { name: 'Open docs/' }).click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 30_000 });
}

test('Open local folder opens a repository folder in place, to edit and commit there', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  await openLocalFolder(page);
  await page.goto(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`);
  await expect(page.getByRole('heading', { level: 1, name: /^Deploy/ })).toBeVisible();
  await expect(page.getByText('Run the pipeline, then check the dashboard.')).toBeVisible();

  // Edit in place: main is protected (the default branch), so the change gets its own branch first.
  await page.goto(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}&mode=edit`);
  const start = page.getByRole('dialog', { name: 'Start a change' });
  await start.getByRole('textbox', { name: 'Name your change' }).fill('docs/local-folder');
  await start.getByRole('button', { name: 'Start change' }).click();
  // A git write (under git's lock in the folder): longer than the 5 s default on a busy machine.
  await expect(start).toHaveCount(0, { timeout: 15_000 });
  const prose = page.locator('.ge-ed-prose');
  await prose.getByText('Run the pipeline, then check the dashboard.').click();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
  await page.keyboard.press('End');
  await page.keyboard.type(' Edited in the folder.');
  await expect(page.getByText('Saved to working tree')).toBeVisible({ timeout: 15_000 });

  // Commit there: the browser asks for the name and email git writes into the commit (global config is out of reach).
  await page.goto('/#/changes');
  const form = page.getByRole('form', { name: 'Commit' });
  await expect(page.getByRole('region', { name: 'Changes' }).getByText('Unstaged · 1')).toBeVisible();
  const identity = form.getByRole('group', { name: 'Your name and email' });
  await identity.getByRole('textbox', { name: 'Name' }).fill('Jonas Weber');
  await identity.getByRole('textbox', { name: 'Email' }).fill('jonas@example.com');
  await identity.getByRole('button', { name: 'Save name and email' }).click();
  await expect(identity).toHaveCount(0, { timeout: 15_000 });
  await form.getByRole('textbox', { name: 'Commit message' }).fill('Edit the deploy guide in the folder');
  await form.getByRole('button', { name: /^Commit all 1 file$/ }).click();
  await expect(form.getByTestId('commit-done')).toBeVisible({ timeout: 15_000 });
  // desktop git's lock is given back once the commit is written.
  expect(
    await page.evaluate(async () => {
      const repos = await (await navigator.storage.getDirectory()).getDirectoryHandle('repos');
      for await (const handle of (repos as unknown as { values(): AsyncIterable<FileSystemDirectoryHandle> }).values()) {
        const git = await handle.getDirectoryHandle('.git');
        return git.getFileHandle('index.lock').then(
          () => true,
          () => false,
        );
      }
      return null;
    }),
  ).toBe(false);
  problems.check();
});

test('a local folder is listed as a folder on this computer on the next visit and opens again from there', async ({ page }) => {
  // Reading a folder handle of the origin's own storage (the stand-in's) back from IndexedDB crashes Playwright's
  // Chromium on Windows (STATUS_BREAKPOINT); a visit after the one that picked the folder has to. Checked by hand
  // there with a real folder instead (D-61).
  test.skip(process.platform === 'win32', "Chromium on Windows crashes reading an OPFS folder handle back from IndexedDB (the stand-in picker's)");
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  await openLocalFolder(page);
  await page.goto('/');
  const row = page.getByRole('button', { name: /Folder on this computer/ });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 30_000 });
  problems.check();
});
