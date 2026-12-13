# @gitedit/platform-web

Browser implementations of the PAL (`@gitedit/platform`) for the web app (`apps/web`): repositories in the Origin
Private File System, app data and recovery drafts in IndexedDB, one writer per repository across tabs with Web Locks,
and the other tabs kept up to date over BroadcastChannel (the "GitEdit.md on the web" plan, "Files" and "Several tabs
on one repository"). **Status: implemented and unit-tested on in-memory stand-ins of the browser APIs
(`./testing`); used by the web app's repo worker (`apps/web/src/repo/`), which runs it on the real APIs in Chromium in
`pnpm e2e:webapp`.**

## Responsibilities

| Export | Contract |
| --- | --- |
| `opfsRoot(storage?)`, `opfsDirectory(root, path, { create })` | The origin's OPFS root (`navigator.storage.getDirectory()`; `UNSUPPORTED` without it) and a folder below it (`NOT_FOUND` when missing). |
| `createOpfsFileSystem(dir)` | The PAL `FileSystem` over an OPFS folder (a repository's working tree), byte-exact. Canonical `RelPath`s only (`INVALID_PATH`), so nothing leaves the folder (OPFS has no links). Writes through `createWritable()`, which replaces the file only on `close()`: a failed or cancelled write keeps the old bytes, a new file whose write fails is removed. `ifMtime` (`null` = must not exist, else `CONFLICT`) checked before the write and, for files that existed, again before the commit. `mkdirp`. `readDir` sorted by code unit, hiding atomic temp names and Chromium's `.crswap` files. `walk` depth first with `ignore` and `includeDirs`. `rename` with the browser's `move()` for files where it exists, otherwise (and for folders) copy and delete; `overwrite` rules as on the desktop (`ALREADY_EXISTS`, a file onto a folder is `INVALID_ARGUMENT`, a non-empty folder `CONFLICT`). `remove` (no trash: deleted files stay in git history). `trueCase` (exact name or `null`; OPFS is case-sensitive and does not normalize names). Errors: `toFsError` maps the `DOMException`s (`NotFoundError` → `NOT_FOUND`, `NoModificationAllowedError` → retryable `LOCKED`, `QuotaExceededError` → `IO_ERROR` with `reason: 'quota'`, `InvalidModificationError` → `CONFLICT`, ...). |
| `OPFS_CAPS` | What the file system reports: case-sensitive, no normalization, no links or exec bit, folder renames by copy, watch `internal` (the repo worker reports its own writes), no trash, local. |
| `openIdbAppDataStore({ indexedDB, keyRange, name })` | `AppDataStore` + `DraftStore` in the IndexedDB database `gitedit` (stores `appdata` and `drafts`; a draft's key is `repoId` + NUL + path), keys listed by prefix and sorted, `close()`. Values are structured-cloned (`DataCloneError` → `INVALID_ARGUMENT`); a full quota is `IO_ERROR` with `reason: 'quota'`. `UNSUPPORTED` without IndexedDB. |
| `requestWriterLock(repoId, { wait, signal, locks })`, `writerLockName(repoId)` | The Web Lock `gitedit:repo-writer:<repoId>`: the tab that holds it writes the repository. Without `wait` it answers `null` at once when another tab holds it; with `wait` it queues (`signal` → `CANCELLED`). `release()` is idempotent; the browser releases it when the tab closes or crashes. `UNSUPPORTED` without Web Locks. |
| `openTabChannel(create?)`, `TabMessage`, `isTabMessage`, `TAB_CHANNEL` | The BroadcastChannel `gitedit-tabs`: `fs-changed` (a repository's changes as PAL watch events, `overflow` to rescan) and `app-data-changed` (a key to read again, the desktop's HostApi v9 rule between windows). Incoming messages are checked; a tab never hears its own. |
| `ensurePersistentStorage(storage?)` | Asks once for persistent storage (so the browser does not evict repositories under pressure) and reports `{ persisted, usage, quota }`; never rejects. Windows only (`persist()` does not exist in workers); the page calls it when the first repository is created, since Firefox asks the user. |
| `./testing`: `MemDir`, `memoryLocks()`, `memoryBroadcast()` | In-memory stand-ins for OPFS (writes commit on `close()`, entries in no particular order, the browser's error names, optional `move`), Web Locks and BroadcastChannel, for tests here and in `apps/web`. Not for production code. |

## Layering

- Browser APIs and `@gitedit/platform` only: no `node:*`, `electron`, React, `@gitedit/app`, `@gitedit/ui`,
  `@gitedit/editor` or the other shell packages (oxlint `no-restricted-imports`). The browser APIs are typed
  structurally (`OpfsDirectoryHandle`, `LockManagerLike`, `BroadcastChannelLike`, `StorageManagerLike`), so the tests
  run in Node on stand-ins.
- No host logic: which repositories exist, which connection hears which event and when a tab takes the writer lock
  is the repo worker's job (`apps/web/src/repo/host.ts`), as it is the desktop host's.

## Requirements

NFR-05 (atomic writes, recovery drafts), NFR-10 (paths, names), FR-REPO-09 (change reporting). IMPLEMENTATION 2.6.

## TODO

- [x] OPFS `FileSystem` (atomic writes, `ifMtime`, renames with and without `move()`, walk, trueCase)
- [x] IndexedDB app data and drafts
- [x] Web Locks writer lock, BroadcastChannel tab messages, persistent storage
- [x] In-memory stand-ins (`./testing`) and unit tests; the real APIs run in Chromium through the repo worker
- [ ] Storage pressure: warn before the quota is reached (`estimate()`), and what to do when the browser evicted a repository
- [ ] Local folder mode (File System Access API, Chromium only): a `FileSystem` over a folder the user picked

## Tests

```sh
pnpm vitest run --project platform-web
```
