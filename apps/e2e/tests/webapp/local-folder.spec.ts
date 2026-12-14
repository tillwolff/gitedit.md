import { expect, test } from '@playwright/test';
import { watchProblems } from './problems';

/**
 * The local folder mode (experimental, Chromium only; F59) in a real Chromium under the enforced CSP: Open local
 * folder… opens a folder in place, read-only. Playwright cannot answer the browser's folder picker, so it is replaced by
 * one that hands back a folder of the origin's own storage: a repository downloaded first with Open repository, which
 * is the same kind of `FileSystemDirectoryHandle` (kept in IndexedDB, permission asked, watched with
 * `FileSystemObserver`) as a folder of the computer.
 */

const REPO_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/acme/platform.git`;

test('Open local folder opens a repository folder in place, read-only, and lists it as a folder on this computer', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  await page.addInitScript(() => {
    (window as unknown as { showDirectoryPicker: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker = async () => {
      const repos = await (await navigator.storage.getDirectory()).getDirectoryHandle('repos');
      for await (const handle of (repos as unknown as { values(): AsyncIterable<FileSystemHandle> }).values())
        if (handle.kind === 'directory') return handle as FileSystemDirectoryHandle;
      throw new DOMException('No folder', 'AbortError');
    };
  });
  await page.goto('/');
  // A repository to open as a folder: downloaded into the browser first.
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
  await page.goto(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`);
  await expect(page.getByRole('heading', { level: 1, name: /^Deploy/ })).toBeVisible();
  await expect(page.getByText('Run the pipeline, then check the dashboard.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit' })).toBeDisabled();

  // Next visit: the folder is in the list, and opens again from there (its permission is asked again where needed).
  await page.goto('/');
  const row = page.getByRole('button', { name: /Folder on this computer/ });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 30_000 });
  problems.check();
});
