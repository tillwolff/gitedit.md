import { GITHUB_APP_CLIENT_ID, GITHUB_APP_SLUG, gitHubAppConfig, type GitHubAppConfig } from '@gitedit/git/hosts';

/**
 * The GitEdit.md GitHub App (F3, D-14, IMPLEMENTATION 3.10) the desktop app signs in with in the browser (device flow):
 * the built-in one (`@gitedit/git/hosts`, shared with the web app), which a development build can replace through the
 * environment.
 *
 * Empty client ID: a build without a GitHub App, and "Sign in to GitHub" asks for a personal access token instead.
 * {@link GITHUB_APP_CLIENT_ID_ENV} and {@link GITHUB_APP_SLUG_ENV} point a development build at another app (tests, a
 * development app); a fork changes the constants.
 */
export { GITHUB_APP_CLIENT_ID, GITHUB_APP_SLUG };

export const GITHUB_APP_CLIENT_ID_ENV = 'GITEDIT_GITHUB_APP_CLIENT_ID';
export const GITHUB_APP_SLUG_ENV = 'GITEDIT_GITHUB_APP_SLUG';

/**
 * The app this run signs in with: in a development build the environment's, else the built-in one. A packaged build
 * ignores the environment, so nothing outside the app can point it at another GitHub App (whose "Choose repositories"
 * would install that app on the user's repositories). Malformed values count as none.
 */
export function gitHubApp(env: Readonly<Record<string, string | undefined>>, packaged: boolean): GitHubAppConfig {
  return gitHubAppConfig((!packaged && env[GITHUB_APP_CLIENT_ID_ENV]) || GITHUB_APP_CLIENT_ID, (!packaged && env[GITHUB_APP_SLUG_ENV]) || GITHUB_APP_SLUG);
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
