/**
 * `@gitedit/app/workers/core` — the worker logic without the worker globals, for shells that build their own worker
 * entries (the desktop renderer injects `@gitedit/platform-electron`'s host proxies) and for in-process tests.
 */
export { createWorkspaceWorkerApi, defaultPorts, type WorkspaceWorkerOptions } from './workspaceCore';
export { createMarkdownWorkerApi, type MarkdownWorkerOptions } from './markdownCore';
export {
  bundledDictionaryLoader,
  createChecksWorkerApi,
  loadHarperGrammar,
  MAX_CHECKED_PAGE_CHARS,
  pageFilter,
  type ChecksWorkerOptions,
  type DictionaryBytes,
} from './checksCore';
export { ignoredKeyOf, ignoredPredicate, matchesIgnoredKey, quoteHash, storedIgnoredKey } from './checksIgnore';
export { createHostAppData, createHostFileSystem, createHostGitPort, createHostWatcher } from './hostPorts';
export type * from './api';
export type * from './host';
