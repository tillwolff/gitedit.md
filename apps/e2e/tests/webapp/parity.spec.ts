import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { browserKeepsFiles, expect, test } from './fixtures';
import { PARITY_REPO_PATH } from './git-host.setup';
import { watchProblems } from './problems';

/**
 * Feature parity on the web (the web plan's phase 4, F57): what a repository opened in the browser does as in the
 * desktop app. Search finds page text, page history follows a page across its rename, Export as HTML downloads the
 * page, Print and Export as PDF open the browser's print dialog, and grammar checks load Harper's WebAssembly. Under
 * the enforced CSP; fails on a violation or an uncaught error.
 */

const REPO_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/${PARITY_REPO_PATH}`;
const GUIDE = 'docs/guides/local-development.md';

async function openRepository(page: Page): Promise<void> {
  await page.getByRole('button', { name: /Open repository/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Open repository' });
  await dialog.getByRole('textbox', { name: 'Repository address' }).fill(REPO_URL);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Team handbook', exact: true })).toBeVisible({ timeout: 60_000 });
}

async function pageMenu(page: Page, item: string): Promise<void> {
  await page.getByRole('button', { name: 'More page actions' }).click();
  await page.getByRole('menu', { name: 'Page actions' }).getByRole('menuitem', { name: item }).click();
}

/**
 * Counts the print dialogs the page's print frames open, and closes each at once as a user would (`afterprint`). A
 * headless browser has no dialog to close; this also keeps a headed run from waiting for one.
 */
async function stubPrintDialogs(page: Page): Promise<() => Promise<{ title: string; text: string }[]>> {
  await page.evaluate(() => {
    const w = window as unknown as { gePrinted: { title: string; text: string }[] };
    w.gePrinted = [];
    new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes)
          if (n instanceof HTMLIFrameElement && n.hasAttribute('srcdoc')) {
            // Stubbed whenever the app reads the frame's window (after its document loaded), not on a `load` event:
            // Firefox can replace the window a `load` listener stubbed (the first about:blank), and the real print()
            // then opened no dialog headless, so the test waited for a print that never came.
            const frame = n;
            const real = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow')!.get!;
            Object.defineProperty(frame, 'contentWindow', {
              configurable: true,
              get() {
                const win = real.call(frame) as Window | null;
                if (win)
                  win.print = () => {
                    w.gePrinted.push({ title: frame.contentDocument!.title, text: frame.contentDocument!.body.textContent ?? '' });
                    win.dispatchEvent(new Event('afterprint'));
                  };
                return win;
              },
            });
          }
    }).observe(document.body, { childList: true });
  });
  return () => page.evaluate(() => (window as unknown as { gePrinted: { title: string; text: string }[] }).gePrinted);
}

test('searches, follows a page across its rename, prints and exports in the browser (F57)', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  await page.goto('/');
  test.skip(!(await browserKeepsFiles(page)), 'This browser keeps no files (Playwright WebKit on Windows): git.spec.ts checks what the app says.');
  await openRepository(page);

  // Search (FR-SRCH-01): the page's text, from the index the workspace worker built in the browser.
  await page.goto(`/#/page?path=${encodeURIComponent('docs/README.md')}`);
  await expect(page.locator('.ge-markdown h1').first()).toHaveText('Team handbook');
  await page.keyboard.press('Control+Shift+F');
  const search = page.getByTestId('overlay-search');
  await expect(search).toBeVisible();
  await page.keyboard.type('"rotate the signing keys"');
  const hit = search.getByRole('option', { name: /Keys/ });
  await expect(hit).toBeVisible({ timeout: 30_000 });
  await expect(hit.locator('mark')).toHaveText(['rotate', 'the', 'signing', 'keys']);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/runbooks%2Fkeys\.md/);

  // Page history (FR-GIT-08) follows the guide to the name it had before the move.
  await page.goto(`/#/page?path=${encodeURIComponent(GUIDE)}`);
  await expect(page.locator('.ge-markdown h1').first()).toHaveText('Local development');
  await page.getByRole('button', { name: 'Page history' }).click();
  const history = page.getByTestId('history-panel');
  await expect(history).toContainText('Say how to stop the dev server');
  await expect(history).toContainText('Move the setup guide into guides');
  await expect(history).toContainText('renamed from');
  await expect(history).toContainText('docs/setup.md');
  await expect(history).toContainText('Write the setup guide');
  await history.getByText('Write the setup guide').click();
  await expect(page.getByTestId('time-travel-banner')).toContainText(/Old version/);
  await expect(page.locator('.ge-markdown').first()).toContainText('Run the dev server and open the app.');
  await expect(page.locator('.ge-markdown').first()).not.toContainText('Press Ctrl C in the terminal.');

  // Export as HTML (FR-MD-13): a download of the self-contained page.
  await page.goto(`/#/page?path=${encodeURIComponent(GUIDE)}`);
  await expect(page.locator('.ge-markdown').first()).toContainText('Press Ctrl C in the terminal.');
  const downloaded = page.waitForEvent('download');
  await pageMenu(page, 'Export as HTML…');
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe('Local development.html');
  const html = await readFile((await download.path())!, 'utf8');
  expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
  expect(html).toContain('Press Ctrl C in the terminal.');
  expect(html).not.toMatch(/<script/i);
  await expect(page.getByText('Exported “Local development” as HTML')).toBeVisible();

  // Print and Export as PDF: the page in a frame without scripts, and the browser's print dialog for it.
  const printed = await stubPrintDialogs(page);
  await pageMenu(page, 'Print…');
  await expect.poll(printed).toHaveLength(1);
  await pageMenu(page, 'Export as PDF…');
  await expect(page.getByText('Choose “Save as PDF” in the print dialog')).toBeVisible();
  await expect.poll(printed).toHaveLength(2);
  for (const p of await printed()) {
    expect(p.title).toBe('Local development');
    expect(p.text).toContain('Press Ctrl C in the terminal.');
  }
  // The frames are gone once the dialogs closed.
  await expect(page.locator('iframe[srcdoc]')).toHaveCount(0);
  problems.check();
});

test('checks grammar with Harper in the browser (F57, FR-CHECK-22)', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  await page.goto('/');
  test.skip(!(await browserKeepsFiles(page)), 'This browser keeps no files (Playwright WebKit on Windows): git.spec.ts checks what the app says.');
  await openRepository(page);
  await page.goto('/#/settings?section=spelling');
  const grammar = page.getByRole('switch', { name: /Check grammar and style/ });
  // The switch's input is visually hidden; its label (the track) takes the click.
  await grammar.locator('xpath=ancestor::label[1]').click();
  await expect(grammar).toBeChecked();
  await page.goto(`/#/page?path=${encodeURIComponent('docs/runbooks/keys.md')}`);
  await expect(page.locator('.ge-markdown').first()).toContainText('This is a example of a sentence.');
  await page.getByTestId('checks-run').click();
  await page.getByRole('menuitem', { name: /^This page/ }).click();
  // Harper's WebAssembly loads on this first use (the first-load budget leaves it out of the first visit).
  const toggle = page.getByTestId('checks-toggle');
  await expect(toggle).toContainText(/\d+ problems?/, { timeout: 60_000 });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  const panel = page.getByTestId('problems-panel');
  await expect(panel).toContainText('Incorrect indefinite article');
  await expect(panel).toContainText('grammar/grammar');
  problems.check();
});

test('downloads a spelling language from the web app itself, with no CDN in the CSP (F57, FR-CHECK-13)', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  const response = await page.goto('/');
  expect(response?.headers()['content-security-policy'] ?? '').not.toContain('jsdelivr');
  test.skip(!(await browserKeepsFiles(page)), 'This browser keeps no files (Playwright WebKit on Windows): git.spec.ts checks what the app says.');
  const fetched: string[] = [];
  // The context, not the page: the repo worker fetches them (a dedicated worker's requests, in every browser).
  page.context().on('request', (r) => {
    if (r.url().includes('dictionary-de')) fetched.push(new URL(r.url()).origin + new URL(r.url()).pathname);
  });
  await openRepository(page);
  await page.goto('/#/settings?section=spelling');
  await page.getByRole('button', { name: 'Add language…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a spelling language' });
  await dialog.getByRole('searchbox', { name: 'Filter languages' }).fill('german');
  const row = dialog.getByRole('listitem').filter({ hasText: 'German (Germany)' });
  await row.getByRole('button', { name: 'Download' }).click();
  await expect(row).toContainText('Installed', { timeout: 60_000 });
  const origin = new URL(page.url()).origin;
  expect(fetched.length).toBeGreaterThan(0);
  for (const url of fetched) expect(url).toMatch(new RegExp(`^${origin.replaceAll('.', '\\.')}/dictionaries/dictionary-de@[^/]+/index\\.(aff|dic)$`));
  // Served beside it, its licence (nginx's caching of /dictionaries/ is checked in apps/web/test/nginx.test.ts).
  expect((await page.request.get(fetched[0]!.replace(/index\.(aff|dic)$/, 'license'))).ok()).toBe(true);
  problems.check();
});
