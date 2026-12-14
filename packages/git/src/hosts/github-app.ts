import type { GitHubAppConfig } from './github-device-flow';

/**
 * The GitEdit.md GitHub App (F3, D-14, D-60, IMPLEMENTATION 3.10) the desktop and the web app sign in with (device
 * flow). A GitHub App's client ID is public and the device flow needs no client secret, so both are in the source. Its
 * token reaches only the repositories the app is installed on, so the account dialog links to where the user chooses
 * them.
 *
 * The app is github.com/apps/gitedit-md, owned by the maintainer's account (registered 2026-12-08): repository
 * permissions Contents and Pull requests read and write, Checks, Commit statuses and Metadata read-only; no account
 * permissions, no webhook, no callback URL, no client secret; expiring user tokens; device flow on; installable by any
 * account. GitHub only lets an app be installed once it has a private key; GitEdit.md never uses one.
 *
 * A fork changes the constants; the desktop's development builds can point at another app through the environment
 * (`apps/desktop/src/main/github-app.ts`).
 */
export const GITHUB_APP_CLIENT_ID = 'Iv23liwRsPWLLzF2Oszs';
/** The app's URL name (`github.com/apps/<slug>`). */
export const GITHUB_APP_SLUG = 'gitedit-md';

const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

/**
 * The app config for a client ID and slug (default: the built-in app). A malformed client ID gives `{ clientId: '' }`
 * (no browser sign-in, only tokens); a malformed slug leaves out the "Choose repositories" page.
 */
export function gitHubAppConfig(clientId: string = GITHUB_APP_CLIENT_ID, slug: string = GITHUB_APP_SLUG): GitHubAppConfig {
  const id = clientId.trim();
  const s = slug.trim().toLowerCase();
  if (!CLIENT_ID_RE.test(id)) return { clientId: '' };
  return { clientId: id, ...(SLUG_RE.test(s) ? { installUrl: `https://github.com/apps/${s}/installations/new` } : {}) };
}
