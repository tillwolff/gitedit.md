# @gitedit/platform-web

Browser implementations of the PAL (`@gitedit/platform`) for the web app (`apps/web`): repositories in the Origin
Private File System, app data and recovery drafts in IndexedDB, one writer per repository across tabs with Web Locks,
and the other tabs kept up to date over BroadcastChannel (the "GitEdit.md on the web" plan, "Files" and "Several tabs
on one repository"). **Status: implemented and unit-tested on in-memory stand-ins of the browser APIs
(`./testing`); used by the web app's repo worker (`apps/web/src/repo/`), which runs it on the real APIs in Chromium in
`pnpm e2e:webapp`. `MemDir`, the in-memory folder tree, is also production code: the web demo's repository lives in
it.**

## Responsibilities

| Export | Contract |
| --- | --- |
| `opfsRoot(storage?)`, `opfsDirectory(root, path, { create })` | The origin's OPFS root (`navigator.storage.getDirectory()`; `UNSUPPORTED` without it) and a folder below it (`NOT_FOUND` when missing). |
| `createOpfsFileSystem(dir)` | The PAL `FileSystem` over an OPFS folder (a repository's working tree), byte-exact. Canonical `RelPath`s only (`INVALID_PATH`), so nothing leaves the folder (OPFS has no links). Writes through `createWritable()`, which replaces the file only on `close()`: a failed or cancelled write keeps the old bytes. A new file is written under a temp name (`.~gitedit-*.tmp`, hidden from listings) and moved in place with `move()`, so it never shows up empty; browsers without `move()` write it in place and remove it when the write fails. Changes run one at a time. `ifMtime` (`null` = must not exist, else `CONFLICT`) checked before the write and again before the commit (`reason: 'changed-while-writing'`). `mkdirp`. `readDir` sorted by code unit. `walk` depth first with `ignore` and `includeDirs`, skipping subfolders that went away. `rename` with the browser's `move()` for files where it exists (a replaced file is moved aside and put back when the move fails), otherwise (and for folders) copy and delete (a failed folder copy is cleaned up). `remove` (no trash: deleted files stay in git history). Error codes and edge cases as `platform-node`'s: `ALREADY_EXISTS` for an existing target or folder (non-recursive `mkdir`, a non-empty folder as rename target), `INVALID_ARGUMENT` for a non-empty folder without `recursive`, a file and a folder replacing each other or `walk` on a file; `readMany` leaves out what it cannot read. `trueCase` (exact name or `null`; OPFS is case-sensitive and does not normalize names). Errors: `toFsError` maps the `DOMException`s (`NotFoundError` → `NOT_FOUND`, `NoModificationAllowedError` → retryable `LOCKED`, `QuotaExceededError` → `IO_ERROR` with `reason: 'quota'`, ...). |
| `OPFS_CAPS` | What the file system reports: case-sensitive, no normalization, no links or exec bit, folder renames by copy, watch `internal` (the repo worker reports its own writes), no trash, local. |
| `openIdbAppDataStore({ indexedDB, keyRange, name })` | `AppDataStore` + `DraftStore` in the IndexedDB database `gitedit` (stores `appdata` and `drafts`; a draft's key is `repoId` + NUL + path), keys listed by prefix and sorted, `close()`. When a newer version of the app upgrades the database, an older tab closes its connection (its calls then fail) instead of blocking it, and an open that another tab blocks fails with `LOCKED` ("close the other tabs"). Values are structured-cloned (`DataCloneError` → `INVALID_ARGUMENT`); a full quota is `IO_ERROR` with `reason: 'quota'`. `UNSUPPORTED` without IndexedDB. |
| `requestWriterLock(repoId, { wait, signal, locks })`, `writerLockName(repoId)` | The Web Lock `gitedit:repo-writer:<repoId>`: the tab that holds it writes the repository. Without `wait` it answers `null` at once when another tab holds it; with `wait` it queues (`signal` → `CANCELLED`). `release()` is idempotent; the browser releases it when the tab closes or crashes. `UNSUPPORTED` without Web Locks. |
| `openTabChannel(create?)`, `TabMessage`, `isTabMessage`, `TAB_CHANNEL` | The BroadcastChannel `gitedit-tabs`: `fs-changed` (a repository's changes as PAL watch events, `overflow` to rescan) `app-data-changed` (a key to read again, the desktop's HostApi v9 rule between windows) and `accounts-changed` (a sign-in or sign-out: read the accounts again). Incoming messages are checked; a tab never hears its own. |
| `createOpfsFileSystem(dir, { caps })` on a picked folder, `LOCAL_FOLDER_CAPS` | The local folder mode (D-61, F59): the same file system over a folder of the computer (`FileSystemDirectoryHandle` from the picker), reporting unknown case sensitivity, a watcher and no local-volume promise. `NotAllowedError` / `SecurityError` (permission taken back) are `PERMISSION_DENIED`. |
| `localFoldersSupported(host?)`, `pickLocalFolder({ mode, host? })`, `folderPermission(handle, mode, { request })` | Whether the browser has `showDirectoryPicker` (Chromium), the picker (`null` when closed, `PERMISSION_DENIED` for folders the browser refuses), and the permission (`granted`, `prompt`, `denied`; `request` asks, in a window right after a press). |
| `openLocalFolderStore({ indexedDB })`, `isLocalFolderId` | Picked folders across visits: their handles in the IndexedDB database `gitedit-local-folders` (its own, so the app data's schema stays), by a random 16-hex-digit id; the same folder picked again keeps its id (`isSameEntry`). |
| `watchLocalFolder(handle, { onEvents, ignore, observer, intervalMs })` | Other programs' changes to a picked folder as PAL watch events: `FileSystemObserver` where the browser has it (moves as delete and create, `unknown` as `overflow`), else, and after the observer errors, polling file sizes and times (first look takes stock). |
| `openSecretStore({ indexedDB, crypto, name })` | `SecretStore` (`get`, `set`, `delete`, `wipe`, `close`) for sign-in tokens (F56a, D-60): the IndexedDB database `gitedit-secrets` holds one **non-extractable** AES-GCM 256 key (`keys`, made on first use; two tabs racing keep the first) and the secrets encrypted with it (`secrets`: a fresh 12-byte IV each, the name as additional data, so a record moved to another name does not decrypt). A secret that no longer decrypts (another key, damaged) is deleted and read as `null`. No script can read the key's bytes and no token is ever stored in clear text, but the browser keeps the key in the same profile, so a copied profile decrypts them (F58 review). `wipe()` deletes the database, key included (sign-out of the last account); every store opens a new one on next use. `UNSUPPORTED` without IndexedDB or WebCrypto. |
| `ensurePersistentStorage(storage?)` | Asks once for persistent storage (so the browser does not evict repositories under pressure) and reports `{ persisted, usage, quota }`; never rejects. Windows only (`persist()` does not exist in workers); the page calls it when the first repository is created, since Firefox asks the user. |
| `MemDir` | A folder tree in memory behind the OPFS interfaces (writes commit on `close()`, entries in no particular order, the browser's error names, optional `move`, `opts.hooks` to fail or pause writes and moves): the web demo's repository, which starts over on every load (`apps/web/src/repo/demo.ts`), and the OPFS stand-in of the tests. It does not model `NoModificationAllowedError` while another writable is open. |
| `./testing`: `MemDir`, `memoryLocks()`, `memoryBroadcast()` | In-memory stand-ins for tests here and in `apps/web`: OPFS (`MemDir`, the same class), Web Locks and BroadcastChannel. `memoryLocks()` and `memoryBroadcast()` are not for production code. |

## Layering

- Browser APIs and `@gitedit/platform` only: no `node:*`, `electron`, React, `@gitedit/app`, `@gitedit/ui`,
  `@gitedit/editor` or the other shell packages (oxlint `no-restricted-imports`). The browser APIs are typed
  structurally (`OpfsDirectoryHandle`, `LockManagerLike`, `BroadcastChannelLike`, `StorageManagerLike`), so the tests
  run in Node on stand-ins.
- No host logic: which repositories exist, which connection hears which event and when a tab takes the writer lock
  is the repo worker's job (`apps/web/src/repo/host.ts`), as it is the desktop host's.

## Requirements

NFR-05 (atomic writes, recovery drafts), NFR-07 (tokens encrypted at rest), NFR-10 (paths, names), FR-REPO-09 (change reporting). IMPLEMENTATION 2.6.

## TODO

- [x] OPFS `FileSystem` (atomic writes, `ifMtime`, renames with and without `move()`, walk, trueCase)
- [x] IndexedDB app data and drafts
- [x] Web Locks writer lock, BroadcastChannel tab messages, persistent storage
- [x] Encrypted secret store for sign-in tokens (`openSecretStore`, F56a)
- [x] `checkOpfsKeepsFiles`: whether the browser keeps what the site saves (F58; Playwright's WebKit on Windows does not)
- [x] In-memory stand-ins (`./testing`) and unit tests; the real APIs run in Chromium through the repo worker
- [ ] Storage pressure: warn before the quota is reached (`estimate()`), and what to do when the browser evicted a repository
- [x] Local folder mode (File System Access API, Chromium only): a `FileSystem` over a folder the user picked, the
      picker and permissions (`readwrite` to edit and commit, `read` what remains when the user refuses that), picked
      folders in IndexedDB, a watcher (D-61)

## Tests

```sh
pnpm vitest run --project platform-web
```
