import type { GitHubAppConfig } from './github-device-flow';

/**
 * The GitEdit.md GitHub App (F3, D-14, IMPLEMENTATION 3.10) the desktop app signs in with in the browser (device flow).
 * A GitHub App's client ID is public and the device flow needs no client secret, so both are in the source. Its token
 * reaches only the repositories the app is installed on, so the account dialog links to where the user chooses them.
 *
 * The app is github.com/apps/gitedit-md, owned by the maintainer's account (registered 2026-12-08): repository
 * permissions Contents and Pull requests read and write, Checks, Commit statuses and Metadata read-only; no account
 * permissions, no webhook, no callback URL, no client secret; expiring user tokens; device flow on; installable by any
 * account. GitHub only lets an app be installed once it has a private key; GitEdit.md never uses one.
 *
 * Empty client ID: a build without a GitHub App, and "Sign in to GitHub" asks for a personal access token instead.
 * {@link GITHUB_APP_CLIENT_ID_ENV} and {@link GITHUB_APP_SLUG_ENV} point a development build at another app (tests, a
 * development app); a fork changes the constants.
 */
export const GITHUB_APP_CLIENT_ID = 'Iv23liwRsPWLLzF2Oszs';
/** The app's URL name (`github.com/apps/<slug>`). */
export const GITHUB_APP_SLUG = 'gitedit-md';

export const GITHUB_APP_CLIENT_ID_ENV = 'GITEDIT_GITHUB_APP_CLIENT_ID';
export const GITHUB_APP_SLUG_ENV = 'GITEDIT_GITHUB_APP_SLUG';

const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

/**
 * The app this run signs in with: in a development build the environment's, else the built-in one. A packaged build
 * ignores the environment, so nothing outside the app can point it at another GitHub App (whose "Choose repositories"
 * would install that app on the user's repositories). Malformed values count as none.
 */
export function gitHubApp(env: Readonly<Record<string, string | undefined>>, packaged: boolean): GitHubAppConfig {
  const clientId = ((!packaged && env[GITHUB_APP_CLIENT_ID_ENV]) || GITHUB_APP_CLIENT_ID).trim();
  const slug = ((!packaged && env[GITHUB_APP_SLUG_ENV]) || GITHUB_APP_SLUG).trim().toLowerCase();
  if (!CLIENT_ID_RE.test(clientId)) return { clientId: '' };
  return { clientId, ...(SLUG_RE.test(slug) ? { installUrl: `https://github.com/apps/${slug}/installations/new` } : {}) };
}

/**
 * e2e only: a local fake of github.com and api.github.com (`http://127.0.0.1:<port>`) that main's GitHub sign-in talks
 * to instead. Ignored in packaged builds and for anything but a loopback http origin.
 */
export const TEST_GITHUB_ORIGIN_ENV = 'GITEDIT_TEST_GITHUB_ORIGIN';

/** {@link TEST_GITHUB_ORIGIN_ENV} when it applies (a development build, a loopback origin), else `null`. */
export function testGitHubOrigin(env: Readonly<Record<string, string | undefined>>, packaged: boolean): string | null {
  const value = env[TEST_GITHUB_ORIGIN_ENV];
  if (packaged || !value) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.origin === value.replace(/\/$/, '') ? u.origin : null;
  } catch {
    return null;
  }
}
