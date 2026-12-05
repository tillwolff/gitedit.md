# @gitedit/platform

The platform abstraction layer (PAL) and the shared conventions every other package builds on. No dependencies,
no DOM, no Node. **Status: implemented.** Changes here are contract changes: keep them small, additive and
discussed with the owners of the packages that consume them.

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/errors.ts` | `ErrorCode` union, `GitEditError` (`code`, `retryable`, `details`), `serializeError`/`deserializeError` (used by `rpc`), `toGitEditError`, `isAbortError`, `throwIfAborted`, `notImplemented(what)`, `assertNever` |
| `src/events.ts` | `Disposable`, `Emitter`, `Observable` (`get()` + `subscribe()`, plugs into `useSyncExternalStore`), `ValueStore`, `mapObservable`, `DisposableStore` |
| `src/tasks.ts` | `Task<T>` (`result`, `progress`, `state`, `cancel()`), `runTask()`, `completedTask()` |
| `src/paths.ts` | `RelPath` (repo-relative, POSIX, NFC), `toRelPath`, `dirname`/`basename`/`extname` (knows `.drawio.svg`/`.drawio.png`), `relativeLink`, `resolveRelative`, `comparePathKey`, `validateFileName`, `WINDOWS_MAX_PATH` |
| `src/fs.ts` | `FileSystem`, `FsCaps` (case sensitivity, symlinks, trash, local volume), `FileStat`, `Watcher`, `WatchEvent` |
| `src/process.ts` | `ProcessRunner`, `ProcessHandle`, `SpawnOptions` (desktop only; the git CLI driver runs on it) |
| `src/appdata.ts` | `AppDataStore` (per-user JSON), `DraftStore`/`Draft` (crash-recovery drafts, NFR-05) |
| `src/shell.ts` | `Dialogs`, `OpenExternal`, `ShellIntegration`, `AccountService` |
| `src/platform.ts` | `Platform`, `PlatformCapabilities`, `WorkspaceHandle`, `WorkspacePorts`, `isAllowedExternalUrl`, `modKeyLabel`, `formatShortcut` |

## Layering

- Imports nothing (not even other `@gitedit/*` packages). Must run in a browser, a worker, Node and Electron.
- Branch on `PlatformCapabilities` flags, never on `Platform.id`/`os` (only shortcut labels may look at `os`).

## Requirements

Cross-cutting: NFR-07 (`isAllowedExternalUrl`), NFR-10 (paths, long paths, case-insensitive file systems),
NFR-12 (capabilities instead of platform checks), FR-GIT-12 / FR-GIT-14 (error codes `LOCKED`,
`OPERATION_IN_PROGRESS`), NFR-05 (draft store contract). IMPLEMENTATION 2.5, 2.6.

## TODO

- [x] Error model, events, tasks, paths, PAL interfaces
- [x] Tests (`test/platform.test.ts`)
- [ ] Add new error codes only together with a guided action in `packages/app/src/services/errors.ts`
- [ ] `FsCaps` probing helpers once `platform-node` lands (case-sensitivity probe, long-path support)

## Tests

`pnpm --filter @gitedit/platform test` or `pnpm vitest --project platform`.
