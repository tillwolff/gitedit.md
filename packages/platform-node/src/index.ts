/**
 * @gitedit/platform-node — Node implementations of the PAL for the desktop host utilityProcess (later also the CLI
 * and MCP server). Only this package (and platform-electron) may import `node:*` modules.
 *
 * Requirement IDs: FR-REPO-09 (watcher), FR-GIT-11..13 (process runner for git), NFR-05 (atomic writes, drafts),
 * NFR-10 (long paths `\\?\`, case-insensitive volumes, NFC/NFD). IMPLEMENTATION 2.6 (desktop column), 3.7, 3.8.
 */
export { createNodeFileSystem, type NodeFileSystem, type NodeFileSystemOptions } from './fs';
export { defaultFsCaps, probeFsCaps, probeLocalVolume } from './caps';
export { createFsWatchBackend } from './fs-watch-backend';
export { createNodeWatcher, resolveGitDirs, type NodeWatcher, type NodeWatcherOptions, type NodeWatchHandle, type WatchBackend } from './watcher';
export {
  createLineSplitter,
  createNodeProcessRunner,
  killProcessTree,
  mergeEnv,
  parseLoginShellOutput,
  whichIn,
  type NodeProcessHandle,
  type NodeProcessRunner,
  type NodeProcessRunnerOptions,
  type NodeRunOptions,
} from './process';
export { createJsonAppDataStore, decodeFileKey, encodeFileKey, type JsonAppDataStore, type JsonAppDataStoreOptions } from './appdata';
export { ATOMIC_TEMP_GLOB, atomicWriteFile, isAtomicTempName, type AtomicWriteOptions } from './atomic';
export { canonicalHostKey, checkRelPath, LONG_PATH_THRESHOLD, longPath, stripLongPrefix, toWorkspaceRelPath } from './paths';
