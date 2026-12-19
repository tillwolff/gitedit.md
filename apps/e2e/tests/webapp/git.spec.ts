import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { browserKeepsFiles, expect, expectKeepsNoFilesHere, KEEPS_NO_FILES, test } from './fixtures';
import { watchProblems } from './problems';

/**
 * The web plan's phase 2 gate (D-60): open a public repository without signing in, then read it offline. The app is
 * built for the local relay and git host of `git-host.setup.ts` (`webapp.config.ts`): the clone runs through the relay
 * with TLS in the tab, as it does against GitHub. Under the enforced CSP; fails on a violation or an uncaught error.
 */

const REPO_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/acme/platform.git`;
const PRIVACY = "GitEdit doesn't store or have access to your files. Your git actions are encrypted, so we can't read any data that goes through our servers.";

async function openRepository(page: Page, url: string): Promise<void> {
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await dialog.getByRole('textbox', { name: 'Repository address' }).fill(url);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
}

test('opens a public repository without signing in, then reads it offline', async ({ page, appNetwork, browserName }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  // The origin `appNetwork` can switch off (the configured one, except in WebKit: fixtures.ts).
  const at = (path: string) => new URL(path, appNetwork.origin).href;
  await page.goto(at('/'));
  await expect(page.getByText(PRIVACY, { exact: true })).toBeVisible();
  // A first visit offers the demo.
  await expect(page.getByRole('heading', { name: 'Try it with the demo repository' })).toBeVisible();

  // An SSH address gets the HTTPS address of the same repository offered.
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  const field = dialog.getByRole('textbox', { name: 'Repository address' });
  await field.fill('git@github.com:acme/platform.git');
  await expect(dialog.getByText('Browsers can’t use SSH addresses. Use the HTTPS address of the same repository.')).toBeVisible();
  await dialog.getByRole('button', { name: /Use this address/ }).click();
  await expect(field).toHaveValue('https://github.com/acme/platform.git');
  await expect(dialog.getByText('GitHub · acme/platform')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  // F58: the start page and Open repository run only the repo worker; the others start with the first repository.
  await expect(page.locator('html')).toHaveAttribute('data-workers', 'idle');

  if (!(await browserKeepsFiles(page))) {
    // Only Playwright's WebKit on Windows (fixtures.ts): the app says so before it downloads anything.
    expectKeepsNoFilesHere(browserName);
    await openRepository(page, REPO_URL);
    await expect(dialog.getByText(KEEPS_NO_FILES)).toBeVisible({ timeout: 30_000 });
    problems.check();
    return;
  }

  await openRepository(page, REPO_URL);
  // Downloaded into the browser and opened at the docs root the repository suggests (docs/), ready to edit.
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('html')).toHaveAttribute('data-workers', 'started');
  await expect(page.getByRole('heading', { level: 2, name: /Pages\s*docs\// })).toBeVisible();
  // Writable (F56b): the tree offers New page.
  await expect(page.getByRole('button', { name: 'New page' }).first()).toBeVisible();
  await page.goto(at(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`));
  await expect(page.getByRole('heading', { level: 1, name: /^Deploy/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit' })).toBeEnabled();
  await expect(page.getByText('Run the pipeline, then check the dashboard.')).toBeVisible();
  // The image comes from the repository in the browser.
  const image = page.getByRole('img', { name: 'Pipeline' });
  await expect(image).toBeVisible();
  expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(120);
  // Video and audio come in parts (Range), as players ask for them to seek.
  const clip = (await image.getAttribute('src'))!.replace(/docs\/img\/pipeline\.svg.*$/, 'docs/media/clip.mp4');
  const part = await page.evaluate(async (url) => {
    const r = await fetch(url, { headers: { Range: 'bytes=2-5' } });
    return { status: r.status, range: r.headers.get('Content-Range'), body: await r.text() };
  }, clip);
  expect(part).toEqual({ status: 206, range: 'bytes 2-5/10', body: '2345' });
  // A reload (as "Reload to update" does) reopens the repository on the same page.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: /^Deploy/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible();

  // Offline: the app, the repository, its pages and its history are all in the browser.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
  });
  await appNetwork.setOffline(true);
  try {
    await page.goto(at('/'));
    // Really offline: what no cache holds does not load. (Chromium and Firefox also tell the page so; WebKit's test
    // takes the server away instead, fixtures.ts.)
    expect(
      await page.evaluate(() =>
        fetch('/not-cached', { cache: 'no-store' }).then(
          () => 'answered',
          () => 'failed',
        ),
      ),
    ).toBe('failed');
    if (browserName !== 'webkit') expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const row = page.getByRole('button', { name: /^acme\/platform, valid\.test/ });
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible();
    await page.goto(at(`/#/page?path=${encodeURIComponent('docs/README.md')}`));
    await expect(page.getByRole('heading', { level: 1, name: /^Platform docs/ })).toBeVisible();
    await page.goto(at(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`));
    await expect(page.getByText('Run the pipeline, then check the dashboard.')).toBeVisible();
    await expect(page.getByRole('img', { name: 'Pipeline' })).toBeVisible();
  } finally {
    await appNetwork.setOffline(false);
  }
  problems.check();
});

test('a repository that is not there says so, and nothing is kept', async ({ page }) => {
  const problems = watchProblems(page);
  await page.goto('/');
  await openRepository(page, REPO_URL.replace('platform.git', 'missing.git'));
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await expect(dialog.getByRole('alert').or(dialog.getByRole('status'))).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('heading', { name: 'Try it with the demo repository' })).toBeVisible();
  problems.check();
});

/** What the git host has: `git <args>` in the bare repository `path` of `git-host.setup.ts`. */
function onServer(path: string, args: string[]): string {
  const root = process.env['GITEDIT_WEBAPP_GIT_ROOT'];
  if (!root) throw new Error('git-host.setup.ts did not run');
  return execFileSync('git', ['--git-dir', join(root, path), ...args], { encoding: 'utf8' }).trim();
}

test('edits a page, commits it offline, then pushes it online (phase 3 gate of the web plan)', async ({ page, appNetwork, browserName }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  const before = onServer('acme/handbook.git', ['rev-parse', 'main']);
  // The origin `appNetwork` can switch off (the configured one, except in WebKit: fixtures.ts).
  const at = (path: string) => new URL(path, appNetwork.origin).href;
  await page.goto(at('/'));
  if (!(await browserKeepsFiles(page))) {
    // Only Playwright's WebKit on Windows (fixtures.ts): nothing can be downloaded there, so nothing to edit (the
    // first test shows what the app says instead).
    expectKeepsNoFilesHere(browserName);
    return;
  }
  await openRepository(page, REPO_URL.replace('platform.git', 'handbook.git'));
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
  });

  // Edit: every edit is written to the repository in the browser shortly after it is made (no Save).
  await page.goto(at(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}&mode=edit`));
  // main is protected (the default branch): the change gets its own branch, which the push publishes. Every browser
  // pushes to the same git host (git-host.setup.ts), so each names its branch after itself.
  const branch = `docs/deploy-${browserName}`;
  const start = page.getByRole('dialog', { name: 'Start a change' });
  const name = start.getByRole('textbox', { name: 'Name your change' });
  await expect(name).toHaveValue('docs/deploy');
  await name.fill(branch);
  await start.getByRole('button', { name: 'Start change' }).click();
  // A git write in the repo worker, like the commit below: Firefox under load takes longer than the 5 s default.
  await expect(start).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: `Branch ${branch}. Open branch menu` })).toBeVisible();
  const prose = page.locator('.ge-ed-prose');
  await prose.getByText('Run the pipeline, then check the dashboard.').click();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
  await page.keyboard.press('End');
  await page.keyboard.type(' Edited in the browser.');
  await expect(page.getByText('Saved to working tree')).toBeVisible({ timeout: 15_000 });

  await appNetwork.setOffline(true);
  try {
    // Changes lists the page; git needs a name and email first, which the browser keeps.
    await page.goto(at('/#/changes'));
    const form = page.getByRole('form', { name: 'Commit' });
    await expect(page.getByRole('region', { name: 'Changes' }).getByText('Unstaged · 1')).toBeVisible();
    const identity = form.getByRole('group', { name: 'Your name and email' });
    await identity.getByRole('textbox', { name: 'Name' }).fill('Jonas Weber');
    await identity.getByRole('textbox', { name: 'Email' }).fill('jonas@example.com');
    await identity.getByRole('button', { name: 'Save name and email' }).click();
    await expect(identity).toHaveCount(0, { timeout: 15_000 });
    await form.getByRole('textbox', { name: 'Commit message' }).fill('Explain where to look after a deploy');
    await form.getByRole('button', { name: /^Commit all 1 file$/ }).click();
    await expect(form.getByTestId('commit-done')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'This branch is not on the remote yet. Publish it now' })).toBeVisible();
    // The page says the commit is only in this browser, and a copy of the repository downloads.
    await page.goto(at(`/#/page?path=${encodeURIComponent('docs/guides/deploy.md')}`));
    await expect(page.getByText(`1 commit on ${branch} is not on the remote yet.`, { exact: false })).toBeVisible({ timeout: 15_000 });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download a copy' }).click();
    expect((await download).suggestedFilename()).toBe('handbook.zip');
  } finally {
    await appNetwork.setOffline(false);
  }
  expect(onServer('acme/handbook.git', ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`])).toBe('');

  // Online again: Publish (in the banner) pushes the branch with the commit, and the git host has exactly it; main is
  // as it was, and the banner goes.
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  // The status bar shows the counts after the push while the operation still runs (it reads the repository again):
  // its button is disabled until Publish has ended. The banner goes once the repo worker has counted the commits no
  // remote has, a read queued behind its git writes: under load in CI that took longer than the 5 s default (Beta PR 165).
  const sync = page.getByRole('button', { name: '0 commits to push, 0 to pull. Sync now' });
  await expect(sync).toBeVisible({ timeout: 30_000 });
  await expect(sync).toBeEnabled({ timeout: 30_000 });
  await expect(page.getByText('not on the remote yet', { exact: false })).toHaveCount(0, { timeout: 15_000 });
  expect(onServer('acme/handbook.git', ['rev-parse', 'main'])).toBe(before);
  expect(onServer('acme/handbook.git', ['log', '-1', '--format=%s|%an|%ae|%P', branch])).toBe(
    `Explain where to look after a deploy|Jonas Weber|jonas@example.com|${before}`,
  );
  expect(onServer('acme/handbook.git', ['show', `${branch}:docs/guides/deploy.md`])).toBe(
    '# Deploy\n\nRun the pipeline, then check the dashboard. Edited in the browser.\n\n![Pipeline](../img/pipeline.svg)',
  );
  expect(onServer('acme/handbook.git', ['fsck', '--no-progress'])).toBe('');
  problems.check();
});

test('removes a repository from this browser, files and history included (F58 security review, S1)', async ({ page, browserName }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  await page.goto('/');
  if (!(await browserKeepsFiles(page))) {
    expectKeepsNoFilesHere(browserName);
    return;
  }
  await openRepository(page, REPO_URL.replace('platform.git', 'handbook.git'));
  await expect(page.getByRole('tree', { name: 'Pages' })).toBeVisible({ timeout: 60_000 });
  const folders = () =>
    page.evaluate(async () => {
      const names: string[] = [];
      const repos = await (await navigator.storage.getDirectory()).getDirectoryHandle('repos').catch(() => null);
      if (repos) for await (const name of (repos as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
      return names;
    });
  expect(await folders()).toHaveLength(1);

  // Back to the start page in the same tab: the repository it showed is closed first, so it can go.
  await page.evaluate(() => {
    location.hash = '#/welcome';
  });
  const list = page.getByRole('list');
  const row = list.getByRole('button', { name: /^acme\/handbook,/ });
  await row.hover();
  await list.getByRole('button', { name: 'Remove acme/handbook from this browser' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove acme/handbook from this browser?' });
  await expect(dialog.getByText('This deletes the downloaded copy, its drafts and its settings from this browser.', { exact: false })).toBeVisible();
  // Everything is on the git host: no warning.
  await expect(dialog.getByRole('button', { name: 'Remove' })).toBeEnabled();
  await expect(dialog.getByText('not pushed yet', { exact: false })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  expect(await folders()).toEqual([]);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Try it with the demo repository' })).toBeVisible();
  problems.check();
});
