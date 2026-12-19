/**
 * Signing in to git hosts, as `@gitedit/git/hosts` (FR-REPO-03, D-14, D-60): GitHub's device flow and token check for
 * the GitEdit.md GitHub App, shared by the desktop's main process and the web app's repo worker, and the hosts the web
 * app takes personal access tokens for. DOM-free and Node-free: every request goes through a `fetch` the caller passes
 * (Electron's `net.fetch`, the relay's encrypted client, `fetch`).
 */
export {
  defaultSleep,
  refreshGitHubToken,
  runDeviceFlow,
  type DeviceCode,
  type DeviceFlowOptions,
  type GitHubAppConfig,
  type GitHubFetch,
  type GitHubResponse,
  type GitHubTokens,
} from './github-device-flow';
export { GITHUB_APP_CLIENT_ID, GITHUB_APP_SLUG, gitHubAppConfig } from './github-app';
export { checkGitHubToken, type GitHubProfile } from './github-user';
export { MAX_SHOWN_ADDRESS, withoutUrlCredentials } from './remote-url';
export {
  basicAuthHeaders,
  checkHostToken,
  cleanToken,
  gitUserName,
  isTokenHostId,
  tokenHost,
  tokenHostOfUrl,
  TOKEN_HOSTS,
  type HostProfile,
  type TokenHost,
  type TokenHostId,
} from './token-hosts';
