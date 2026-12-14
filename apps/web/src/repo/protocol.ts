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
 * worker answers on `ports[0]` once it has it, so a call that opens the folder can never overtake it.
 */
export const REPO_LOCAL_FOLDER = 'gitedit:local-folder';

export interface RepoLocalFolderMessage {
  readonly type: typeof REPO_LOCAL_FOLDER;
  readonly id: string;
  readonly name: string;
  /** A `FileSystemDirectoryHandle` (structured clone keeps it a handle). */
  readonly handle: unknown;
}

export const isRepoLocalFolder = (data: unknown): data is RepoLocalFolderMessage =>
  typeof data === 'object' &&
  data !== null &&
  (data as { type?: unknown }).type === REPO_LOCAL_FOLDER &&
  typeof (data as { id?: unknown }).id === 'string' &&
  typeof (data as { name?: unknown }).name === 'string' &&
  typeof (data as { handle?: unknown }).handle === 'object' &&
  (data as { handle?: unknown }).handle !== null;
