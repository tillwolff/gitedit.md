/**
 * @gitedit/platform-web — the browser implementations of the PAL: the working
 * tree in OPFS, app data and drafts in IndexedDB, one writer per repository across tabs (Web Locks), tab-to-tab
 * messages (BroadcastChannel) and persistent storage. Browser APIs only: no Node, no Electron, no React, no app.
 *
 * Owns NFR-05 (drafts and app data on the web), NFR-10 (paths) and FR-GIT-11 (no repo-private state) for the web shell.
 */
export * from './opfs';
export * from './memory';
export * from './idb';
export * from './locks';
export * from './channel';
export * from './storage';
export * from './local-folder';
export * from './secrets';
export { domName } from './idb-util';
