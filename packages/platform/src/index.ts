/**
 * @gitedit/platform — the platform abstraction layer (PAL). No dependencies, DOM-free and Node-free.
 *
 * Owns errors, tasks, paths, FileSystem, Watcher, AppDataStore/DraftStore, Dialogs, OpenExternal, ProcessRunner,
 * AccountService and Platform. Requirement IDs: NFR-10 (paths),
 * NFR-05 (drafts), FR-GIT-11 (no repo-private state), NFR-07 (external URL allow-list).
 */
export * from './errors';
export * from './events';
export * from './tasks';
export * from './paths';
export * from './glob';
export * from './fs';
export * from './process';
export * from './appdata';
export * from './shell';
export * from './platform';
