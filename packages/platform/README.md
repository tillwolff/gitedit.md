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
| `src/glob.ts` | The matcher for the globs of a repository's own settings (`.gitedit/checks.json`, `.gitedit/config.yml`; review R3-8 and P2, P3, P8 of the review of its fixes). `compileGlob(glob)` and `compileGlobs(globs, budget?)` read a glob into steps and walk them over a path, in a time bounded by the length of the glob times the length of the path whatever the glob looks like; no regular expression is made and `{}` is never expanded. Grammar: `*`, `?`, `**`, `[]`, `{}`, a leading `!`, `\` before a character meant as itself; every other character stands for itself. For that grammar it answers as picomatch 4 with `dot: true` did (`packages/checks/test/glob-picomatch.test.ts` compares the two over generated globs and lists the differences that are on purpose). `globWarning(glob)` is the sentence the settings show for a glob that is not read the way its writer may expect (round brackets as a group, a `\` before a letter or digit, too long). Limits: `MAX_GLOB_LENGTH` (1,024 characters for one glob) and `MAX_GLOB_CHARACTERS` (16,384 characters for the patterns of one file, `globBudget()`; entries without a wildcard do not count). A glob over either only matches the path written exactly like it; `GlobList.overBudget` and `GLOB_OVER_BUDGET` are for the warning. |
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
- [x] The matcher for a repository's globs (`src/glob.ts`, `test/glob.test.ts`; the comparison with picomatch is in
      `packages/checks/test/glob-picomatch.test.ts`, where picomatch resolves)
- [x] New error codes come with a guide in `packages/app/src/services/errors.ts`: its `GUIDES` is a full
      `Record<ErrorCode, …>`, so a code without one does not compile (T23)
- [x] `FsCaps` probing: `probeFsCaps` in `platform-node` (`src/caps.ts`: case sensitivity, Unicode normalization,
      symlinks, exec bit) and `probeLocalVolume`; long paths need no probe, `platform-node` uses `\\?\` paths on Windows
      (`longPath()`)

## Tests

`pnpm --filter @gitedit/platform test` or `pnpm vitest --project platform`.
