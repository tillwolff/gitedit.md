import { isLocalFolderId } from '@gitedit/platform-web';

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
 * A folder of the computer the page just picked (the local folder mode, F59), handed to the repo worker directly so
 * the worker uses this handle for the rest of the visit instead of reading it back from IndexedDB (cheaper, and
 * Chromium on Windows crashes reading a folder of its own storage back from there, which the e2e test picks). The
 * handle itself follows on the port in `ports[0]` (`local-share.ts`), so a handle the worker cannot take is answered
 * too; the worker answers there once it has it, so a call that opens the folder can never overtake it.
 */
export const REPO_LOCAL_FOLDER = 'gitedit:local-folder';

export interface RepoLocalFolderMessage {
  readonly type: typeof REPO_LOCAL_FOLDER;
  /** The store's id (`isLocalFolderId`). */
  readonly id: string;
  readonly name: string;
}

export const isRepoLocalFolder = (data: unknown): data is RepoLocalFolderMessage =>
  typeof data === 'object' &&
  data !== null &&
  (data as { type?: unknown }).type === REPO_LOCAL_FOLDER &&
  isLocalFolderId((data as { id?: unknown }).id) &&
  typeof (data as { name?: unknown }).name === 'string';

/**
 * The page's first message (F58 review): whether this tab continues the browser session (a reload or a restored tab:
 * its `sessionStorage` knew it, `browser-session.ts`), and when its page found the session new by the session cookie
 * (`startedAt`, else `null`). A new browser session signs out of a GitHub sign-in made without "Stay signed in"
 * (`accounts.ts`).
 */
export const REPO_SESSION = 'gitedit:session';

export interface RepoSessionMessage {
  readonly type: typeof REPO_SESSION;
  readonly continuing: boolean;
  readonly startedAt: number | null;
}

export const isRepoSession = (data: unknown): data is RepoSessionMessage =>
  typeof data === 'object' &&
  data !== null &&
  (data as { type?: unknown }).type === REPO_SESSION &&
  typeof (data as { continuing?: unknown }).continuing === 'boolean' &&
  ((data as { startedAt?: unknown }).startedAt === null || Number.isFinite((data as { startedAt?: unknown }).startedAt));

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
