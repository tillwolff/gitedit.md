import { browserKeepsFiles, expect, expectKeepsNoFilesHere, KEEPS_NO_FILES, test } from './fixtures';
import { watchProblems } from './problems';
import { APPROVE_DEVICE_PATH, FAKE_USER_CODE } from './git-host.setup';

/**
 * The sign-in gate (F56, D-60; WebSignIn board): a private repository asks for a sign-in; GitHub's sign-in by code runs
 * in the repo worker through the relay (here against the fake GitHub on the local git host, `git-host.setup.ts`), and
 * then the private repository opens. Under the enforced CSP; fails on a violation or an uncaught error.
 */
const PRIVATE_URL = `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}/acme/private.git`;

test('signs in to GitHub by code, then opens a private repository', async ({ page, request, browserName }) => {
  test.setTimeout(120_000);
  const problems = watchProblems(page);
  await page.goto('/');
  // Where the browser keeps no files (only Playwright's WebKit on Windows, fixtures.ts), every open says so before it
  // downloads or asks for anything; the sign-in itself works there.
  const keepsFiles = await browserKeepsFiles(page);
  if (!keepsFiles) expectKeepsNoFilesHere(browserName);

  // Without a sign-in the private repository asks for one.
  await page.getByRole('button', { name: /Open repository/ }).click();
  const open = page.getByRole('dialog', { name: 'Open repository' });
  await open.getByRole('textbox', { name: 'Repository address' }).fill(PRIVATE_URL);
  await open.getByRole('button', { name: 'Open', exact: true }).click();
  if (keepsFiles) {
    await expect(open.getByText('Sign-in needed')).toBeVisible({ timeout: 30_000 });
    await expect(open.getByRole('button', { name: 'Sign in' }).first()).toBeVisible();
  } else await expect(open.getByText(KEEPS_NO_FILES)).toBeVisible({ timeout: 30_000 });
  // (The local host is not github.com, so its "Sign in" would pick "Other server": sign in from the start page.)
  await open.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: /Sign in to GitHub/ }).click();

  // Sign in by code: the code, the warning, "Stay signed in", and the dialog closes once GitHub confirmed it.
  const signIn = page.getByRole('dialog', { name: 'Sign in to your git host' });
  await expect(signIn.getByLabel(`Code ${FAKE_USER_CODE}`)).toBeVisible({ timeout: 30_000 });
  await expect(signIn.getByText(/Never enter a code that someone sent you/)).toBeVisible();
  // The checkbox is visually hidden inside its label: press the label like a pointer user does.
  const stay = signIn.getByRole('checkbox', { name: /Stay signed in on this browser/ });
  await signIn.getByText('Stay signed in on this browser').click();
  await expect(stay).toBeChecked();
  // Confirm the code "on GitHub" (the fake's stand-in); the flow's next poll gets the token.
  const approve = await request.post(`https://127.0.0.1:${process.env['GITEDIT_WEBAPP_GIT_PORT']}${APPROVE_DEVICE_PATH}`, { ignoreHTTPSErrors: true });
  expect(approve.ok()).toBe(true);
  await expect(signIn).toBeHidden({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: /Signed in as maria-keller/ })).toBeVisible();

  // The private repository opens now, with the sign-in's token sent only from the repo worker.
  await page.getByRole('button', { name: /Open repository/ }).click();
  await open.getByRole('textbox', { name: 'Repository address' }).fill(PRIVATE_URL);
  await open.getByRole('button', { name: 'Open', exact: true }).click();
  if (keepsFiles) await expect(page.getByRole('tree', { name: 'Pages' }).getByRole('treeitem', { name: 'Platform docs' })).toBeVisible({ timeout: 60_000 });
  else await expect(open.getByText(KEEPS_NO_FILES)).toBeVisible({ timeout: 30_000 });

  // The sign-in survives a reload, and no token is readable from the page's storage.
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Signed in as maria-keller/ })).toBeVisible({ timeout: 30_000 });
  const stored = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('gitedit-secrets');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const all = await new Promise<unknown[]>((resolve) => {
      const r = db.transaction('secrets').objectStore('secrets').getAll();
      r.onsuccess = () => resolve(r.result);
    });
    const text = all.map((v) => new TextDecoder('latin1').decode(new Uint8Array((v as { data: ArrayBuffer }).data))).join('');
    return { count: all.length, text, local: JSON.stringify(localStorage), session: JSON.stringify(sessionStorage) };
  });
  expect(stored.count).toBe(1);
  for (const where of [stored.text, stored.local, stored.session]) expect(where).not.toContain('ghu_');

  // Signing out removes it.
  await page.getByRole('button', { name: /Signed in as maria-keller/ }).click();
  await page.getByRole('dialog', { name: 'Sign in to your git host' }).getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: /Sign in to GitHub/ })).toBeVisible();
  problems.check();
});
