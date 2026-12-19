import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, unexpectedErrors, type Launched } from './support';

/**
 * Sign in to GitHub in the built app (FR-REPO-03, F3) against a local fake of github.com and api.github.com
 * (`GITEDIT_TEST_GITHUB_ORIGIN`, development builds only): the browser sign-in's code, main polling GitHub until the
 * code is confirmed, the account in every window and "Choose repositories"; then a personal access token.
 *
 * Regression: main sent its GitHub requests through the default session, whose network filter cancels every request
 * but images (`net::ERR_BLOCKED_BY_CLIENT`), so "Sign in" with a token always said GitHub could not be reached.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

const CLIENT_ID = 'Iv23liE2ETEST';
const PAT = 'github_pat_11E2E0000000000000000_e2etokenvalue';

let l: Launched;
let server: Server;
const requests: { path: string; form: Record<string, string>; auth?: string }[] = [];
let polls = 0;

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(body));
      requests.push({ path: req.url ?? '', form, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) });
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (req.method === 'POST' && req.url === '/login/device/code' && form['client_id'] === CLIENT_ID)
        return json(200, { device_code: 'e'.repeat(40), user_code: 'E2EC-0DE5', verification_uri: `${origin}/login/device`, expires_in: 900, interval: 1 });
      if (req.method === 'POST' && req.url === '/login/oauth/access_token') {
        // The user confirms the code on GitHub after the first poll.
        if (++polls < 2) return json(200, { error: 'authorization_pending' });
        return json(200, {
          access_token: 'ghu_e2eaccesstoken',
          token_type: 'bearer',
          scope: '',
          expires_in: 28800,
          refresh_token: 'ghr_e2erefresh',
          refresh_token_expires_in: 15897600,
        });
      }
      if (req.method === 'GET' && req.url === '/user') {
        const token = req.headers.authorization?.replace(/^Bearer /, '');
        if (token === 'ghu_e2eaccesstoken' || token === PAT) return json(200, { login: 'octocat' });
        return json(401, { message: 'Bad credentials' });
      }
      json(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  l = await launch('clean', {
    env: { GITEDIT_TEST_GITHUB_ORIGIN: origin, GITEDIT_GITHUB_APP_CLIENT_ID: CLIENT_ID, GITEDIT_GITHUB_APP_SLUG: 'gitedit-md-e2e' },
  });
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
  server?.close();
});

test('signs in in the browser with the code GitHub gives, and links to the repositories the app may use', async () => {
  const { win } = l;
  await go(win, '#/settings?section=accounts');
  await win.getByRole('button', { name: 'Sign in to GitHub' }).click();
  const dialog = win.getByRole('dialog', { name: 'Sign in to GitHub' });
  await expect(dialog.getByLabel('Code E2EC-0DE5')).toBeVisible({ timeout: 20_000 });
  await l.shot('github-sign-in-code');
  // Confirmed on (fake) GitHub: main's next poll gets the token, the dialog closes by itself.
  await expect(dialog).toHaveCount(0, { timeout: 20_000 });
  await expect(win.getByText('Signed in as octocat.', { exact: false }).first()).toBeVisible();
  // The device flow sends the client ID, never a secret; the token never reaches the page.
  expect(requests.find((r) => r.path === '/login/device/code')?.form).toEqual({ client_id: CLIENT_ID });
  expect(requests.filter((r) => Object.keys(r.form).some((k) => /secret/i.test(k)))).toEqual([]);
  expect(requests.find((r) => r.path === '/user')?.auth).toBe('Bearer ghu_e2eaccesstoken');
  const html = await win.content();
  expect(html).not.toContain('ghu_e2eaccesstoken');
  expect(html).not.toContain('ghr_e2erefresh');
  await win.getByRole('button', { name: 'Sign out…' }).click();
  const account = win.getByRole('dialog', { name: 'GitHub account' });
  await expect(account.getByRole('button', { name: 'Choose repositories' })).toBeVisible();
  await l.shot('github-account-browser');
  await account.getByRole('button', { name: 'Sign out' }).click();
  await expect(account).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('signs in with a personal access token', async () => {
  const { win } = l;
  await win.getByRole('button', { name: 'Sign in to GitHub' }).click();
  const dialog = win.getByRole('dialog', { name: 'Sign in to GitHub' });
  await dialog.getByRole('button', { name: 'Use a token' }).click();
  await dialog.getByLabel('Personal access token').fill(PAT);
  await dialog.getByRole('button', { name: 'Sign in' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 20_000 });
  await expect(win.getByText('Signed in as octocat.', { exact: false }).first()).toBeVisible();
  expect(requests.filter((r) => r.path === '/user').at(-1)?.auth).toBe(`Bearer ${PAT}`);
  expect(await win.content()).not.toContain(PAT);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
