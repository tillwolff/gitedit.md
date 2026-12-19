# @gitedit/platform-node

Node implementations of the PAL (`@gitedit/platform`) for the desktop host utility process (and later a CLI and the
MCP server, FR-AI-07). **Status: implemented, tested against real temp folders (run on Windows; POSIX-only cases
are separate tests) and used by the desktop host (`apps/desktop/src/host/host-api.ts`).**

## Responsibilities

| Export | Contract |
| --- | --- |
| `createNodeFileSystem({ root, probe, probeDir, trash, writeDelayMs })` | `fs/promises` `FileSystem`, byte-exact. Atomic writes (temp file `.~gitedit-*.tmp` in the same folder, `fsync`, rename; Windows sharing violations retried for about 1 s, then retryable `IO_ERROR`), `\\?\` long paths, `ifMtime` optimistic concurrency (`null` = must not exist, else `CONFLICT`; checked again right before the rename, so another program's change during a slow `fsync` fails the write instead of being replaced), `mkdirp` (no folder calls when the file exists), containment (`..`, absolute paths and symlinks/junctions leading outside fail with `OUTSIDE_WORKSPACE`), NFD names found under NFC RelPaths, case-only renames through a temp name, `remove({ toTrash })` through the injected `trash(absPath)` port, `trueCase`, `FsCaps` probing. Extra: `root`, `realRoot`, `absolutePath(rel)` |
| `probeFsCaps(dir)`, `defaultFsCaps()`, `probeLocalVolume(realRoot)` | case sensitivity, Unicode normalization, symlinks, exec bit (probe files are created and removed in the git dir); whether the root is on a local volume (`localVolume`, D-36: Linux by the `statfs` type, macOS by the volume's type and `local` flag from `df -P` and `mount`, Windows by a drive-letter real path; network volumes, FUSE on Linux and macOS, and anything unknown or not answered within 5 s are not local; Windows drive letters served by user-mode file systems such as rclone count as local; only the root's volume is looked at) |
| `createNodeWatcher(root, { gitDir, commonDir, batchMs, maxBatchPaths, backend, scanNewFolders })` | `@parcel/watcher` (on Windows `createFsWatchBackend()`, Node's recursive `fs.watch`, D-49: `@parcel/watcher` crashes there when a watch ends while files change) over the working tree and the git dir(s) (reported as `.git/...` paths; linked worktrees watch the per-worktree and the common dir; `objects/`, `logs/`, `hooks/`, `lfs/` ignored), native ignore globs, NFC RelPaths, one batch per `batchMs`, `overflow` on OS drops or huge batches, `watch()` resolves once the OS watch is armed; `close()` waits for the native unsubscribe; the OS backend is named explicitly (no Watchman probe, which flashed a console window on Windows); a new folder (moved in, copied, written by a tool) is listed and its entries reported as created, and on Linux, where `@parcel/watcher`'s inotify backend does not watch the folders inside a new folder, one that holds folders gets a subscription of its own (`scanNewFolders`, at most 32, then the tree is subscribed again) |
| `createNodeProcessRunner({ loginShellPath, killGraceMs, maxStderr })` | `spawn` without a shell (argv only), sanitized env with `env` merged over it, `cwd`, stdin, stdout bytes / stderr text / line callbacks (`onStdoutLine`, `onStderrLine`), exit code + signal, `timeoutMs` (`TIMEOUT`), `maxBuffer` (`IO_ERROR`), `AbortSignal` kills the whole tree (`taskkill /T /F` on Windows, process group with SIGTERM then SIGKILL elsewhere) and rejects `CANCELLED` after the child exited; `which` through the login-shell `PATH` on macOS/Linux |
| `createJsonAppDataStore(dir, { writeDelayMs })` | `AppDataStore` (`kv/<key>.json`) + `DraftStore` (`drafts/<repoId>/<path>.json`, the draft carries its `baseBlobOid`), atomic JSON writes serialized per key, portable case-safe file names (`encodeFileKey`) |
| `toWorkspaceRelPath(root, abs)`, `checkRelPath(p)`, `longPath(abs)` | host path -> `RelPath` (NFC, POSIX, `OUTSIDE_WORKSPACE`), RelPath validation (incl. Windows reserved names, ADS, trailing dots), `\\?\` prefixing |
| `canonicalHostKey(abs)` | comparison key of a path as it is on disk (8.3 short names, case, links resolved; nearest existing ancestor for new paths), shared by the desktop main and host for folder and file grants (NFR-07) |

## Layering

- May import `node:*`, `@parcel/watcher`, `picomatch`, `@gitedit/platform`, `@gitedit/text`.
- Only this package, `platform-electron` and `apps/desktop` may import `node:*` (oxlint `no-restricted-imports`).
- No domain logic: tree building, link rewriting, debouncing/echo suppression and git parsing belong to `workspace` and
  `git`. `LANGUAGE=C` and other git environment rules are the git driver's job.

## Requirements

FR-REPO-09 (watcher), FR-GIT-11, FR-GIT-12, FR-GIT-13 (process runner, lock-friendly I/O), NFR-05 (atomic writes,
drafts), NFR-10 (long paths, case-insensitive volumes, NFC/NFD). IMPLEMENTATION 2.6, 3.1, 3.7, 3.8.

## TODO

- [x] `createNodeFileSystem` incl. atomic write + Windows rename retry, long paths, `ifMtime`, trash port
- [x] `FsCaps` probe (case sensitivity, Unicode normalization, symlinks, exec bit, local volume) on open (`probe: true`)
- [x] `createNodeWatcher` (`@parcel/watcher` subscribe, batching, overflow, git dir events, linked worktrees)
- [x] Windows: `fs.watch` backend instead of `@parcel/watcher` (D-49); switch back once parcel-bundler/watcher#262 is fixed
- [x] `createNodeProcessRunner` (no shell, env sanitizing, tree kill, timeout, output guard, login-shell PATH)
- [x] `createJsonAppDataStore` + draft files
- [x] `toWorkspaceRelPath`
- [x] Wired into `apps/desktop/src/host/host-api.ts`; the `trash` port asks the main process (`shell.trashItem`), since
      the utilityProcess has no shell API
- [x] Tests against temp directories (`node:os` `tmpdir()`), incl. a CRLF/BOM round trip through `@gitedit/text`, long
      paths, case-only renames, concurrent atomic writes, Windows sharing violations, watcher events and overflow,
      process tree kill

`writeDelayMs` (both): test only, the desktop host's e2e slow-disk hook (`GITEDIT_TEST_FS_DELAY_MS`, never in packaged
builds): every write takes that much longer, file writes where the temp file's `fsync` is.

## Tests

`pnpm --filter @gitedit/platform-node test` or `pnpm vitest --project platform-node` (Node environment). The watcher
and process tests spawn real processes (`git`, `node`, PowerShell on Windows).
