/**
 * The one message the repo worker takes outside RPC: a new connection, with its `MessagePort` in `ports[0]`. The page
 * sends one for itself and one for each worker that talks to the repository directly (the workspace worker), so that
 * file bytes go worker to worker and events reach the connection they belong to.
 */
export const REPO_CONNECT = 'gitedit:repo-connect';

export interface RepoConnectMessage {
  readonly type: typeof REPO_CONNECT;
}

export const isRepoConnect = (data: unknown): data is RepoConnectMessage =>
  typeof data === 'object' && data !== null && (data as { type?: unknown }).type === REPO_CONNECT;

/**
 * A connection for the sign-in (`./accounts.ts`, D-60): the page asks for account states and starts sign-ins over it,
 * and hears every change (`account-changed`). Tokens never cross it.
 */
export const ACCOUNTS_CONNECT = 'gitedit:accounts-connect';

export interface AccountsConnectMessage {
  readonly type: typeof ACCOUNTS_CONNECT;
}

export const isAccountsConnect = (data: unknown): data is AccountsConnectMessage =>
  typeof data === 'object' && data !== null && (data as { type?: unknown }).type === ACCOUNTS_CONNECT;
