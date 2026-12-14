# D-61: The web app's local folder mode opens folders read-only, refuses what it cannot read, and recognises CRLF checkouts itself

Status: Proposed · Date: 2026-12-14 · Refines: D-03 (local-folder mode), D-60 (the web version), FR-REPO-01, FR-GIT-11 to FR-GIT-14

## Context

The web plan ("GitEdit.md on the web: what has to change", 13 Dec 2026) ships a local folder mode next to the
repositories the web app keeps in the browser: a folder of the user's computer, opened with the File System Access
API (`showDirectoryPicker`, Chromium browsers only), experimental. Unlike an OPFS repository, desktop git made that
folder and keeps writing it. The plan lists the known problems and asks to check each of them again against real git
before building on them, and to start with read-only git: writes come after in-browser commits exist (F56).

The recheck (`packages/git/test/web-local.test.ts`, docs/specs/web-git-parity.md "Local folder mode") found:

- Line endings: a checkout Git for Windows made with `core.autocrlf=true` (its system config) shows every file as
  changed to isomorphic-git, which cannot read global or system config; git shows none. With the setting added for the
  browser, isomorphic-git 1.45.10 matches git, including files committed with CRLF (its "safer autocrlf" rule). The
  same holds for `.gitattributes` that convert every file (`* text=auto eol=crlf`).
- Index version 4 (`feature.manyFiles`): isomorphic-git refuses it, but our index reader reads it, and the same entries
  rewritten as version 3 give the same status as git.
- A split index, a sparse index, SHA-256 objects, reftable and unknown repository extensions: isomorphic-git cannot read
  them. A linked worktree's git folder is outside the picked folder, so the browser cannot reach it.
- Packs: isomorphic-git loads a whole pack to read one object, so a pack over the web app's limit (100 MB) would take
  the tab's memory on the first read.
- `index.lock`: git refuses to write the index while it exists, so a lock the browser holds keeps desktop git out
  (for the write phase; the File System Access API has no exclusive create, so taking it is best effort).

## Decision

- **Read-only first.** A local folder opens read-only: git and the working tree (`READ_ONLY`, the editor's read-only
  notice). The browser asks only for read permission. Editing and commits come with the write phase, after F56.
- **Refuse what cannot be read.** Before opening, the repo worker inspects the folder (`inspectLocalRepository`): SHA-256,
  reftable, unknown extensions, a split or sparse index, a linked worktree or a submodule's checkout, or a pack over
  the limit do not open; the user gets the reason and the desktop app (`UNSUPPORTED`, `reason: 'local-folder'`).
  Hooks, signing and submodules open (they only matter to writes, or are not shown).
- **Line endings without a question.** Instead of asking how the repository is checked out (the plan's approach), the
  first status looks: when at least 3 changed files, and at least 80% of them, differ from the index only in CRLF, the folder is taken
  as a `core.autocrlf=true` checkout and the setting is added for the browser (`createLocalIsoGitFs`, read only, never
  written into the folder). `.gitattributes` that convert every file add it from the start; the repository's own
  `core.autocrlf` always wins, as in git. A few files saved with CRLF on purpose among other changes stay changes; when
  they are nearly all the changes, they are taken for a CRLF checkout too (the ambiguity the plan wanted to ask about).
- **Index version 4** is read as version 3 in memory, never written back.
- **Other programs** are seen with `FileSystemObserver` (Chromium 133+), else by polling file times every 2 s: the
  working tree's changes go to the watches, the git folder's as `repo-change` with the lock files in the snapshot.
- **Where it lives.** Picked folders are kept in their own IndexedDB database (`gitedit-local-folders`) by a random
  id; the app names them `/local/<id>` and shows "Folder on this computer" (the browser never tells a page a folder's
  path). The page asks for the permission again before the repo worker opens one (only a window may ask, right after a
  press). The start page offers "Open local folder…", marked Experimental, only where the browser has the picker.
  A folder picked in this visit goes from the page to the repo worker by `postMessage`, and both keep its handle in
  memory: neither reads it back from IndexedDB in that visit. Chromium 153 on Windows crashes the whole browser
  reading a folder handle of the origin's own storage (OPFS) back from IndexedDB, while posting the same handle works.

## Consequences

- Repositories made with `feature.manyFiles` open; every status hashes every file, because desktop git's
  index never matches the browser's file times (2 to 3 s on 5,000 pages).
- A `.gitattributes` with rules for some files only, or `core.autocrlf=input` set globally, is not seen: a few files may
  show as changed that git does not show, until the write phase reads `.gitattributes` per file.
- The e2e test cannot answer the browser's folder picker (Playwright cancels it), so its stand-in picker returns an
  OPFS folder. Reopening on the next visit has to read the handle back from IndexedDB, so that test is skipped on
  Windows, and CI runs `e2e:webapp` only on Windows: it runs on Linux and macOS machines only. Folders of the computer
  are a different kind of handle, read back from IndexedDB by many web apps; reopening one after a reload is checked by
  hand in Chrome on Windows before the mode loses its Experimental label.
- The write phase must: take `index.lock` before writing the index and check the index did not change before the
  commit, ask for the user's name and email (global config is out of reach), say that hooks and signing do not run,
  ask for `readwrite` permission, and stop refusing writes in `createLocalIsoGitFs`.
