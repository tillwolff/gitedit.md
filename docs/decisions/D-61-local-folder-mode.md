# D-61: The web app's local folder mode edits and commits in place under git's own index.lock, refuses what it cannot read, and recognises CRLF checkouts itself

Status: Accepted (2026-12-15) · Date: 2026-12-14 (write phase added 2026-12-15) · Refines: D-03 (local-folder mode), D-60 (the web version), FR-REPO-01, FR-GIT-11 to FR-GIT-14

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

- **Read-only first, then the write phase.** The first version opened local folders read-only. Since the write phase
  (F59's second half, after F56) the page asks to edit the folder (`readwrite`): pages are edited in place, and
  staging, commits, branches, switching and discarding run there. A user who allows reading only gets the folder
  read-only (`READ_ONLY`, "may read this folder but not change it").
- **Git's own lock, taken first.** Every git write in a local folder runs after the others (one queue per folder) and
  first creates `.git/index.lock` the way git does, with the other locks git takes for the same work: `HEAD.lock` and
  the current branch's ref lock for a commit, `HEAD.lock` and `config.lock` for switching branches, `packed-refs.lock`
  and `config.lock` for deleting a branch; if one exists, it refuses (`LOCKED`, reason `local-git-lock`, with the path to delete when no git program is
  running) and leaves it alone. The File System Access API has no exclusive create, so the lock is created empty and
  never written: if git created it in the same moment, the browser never overwrites git's, and before every write in
  `.git` (objects aside) the browser checks that its locks are still there, empty and with the time it made them (git
  fills its lock before it renames it into place) and, before writing the index, that the index's checksum is the one it last read or wrote.
  Either failing stops the write (`LOCKED`) before the index or a ref changes; so does a branch switch another program
  made between reading HEAD and taking the branch's lock. The locks go when the write ends, and only while they are
  still the browser's; the snapshot does not report them as another program's. The browser records the locks it holds
  in its app data (path and time made): when a tab closes in the middle of a write, or a lock cannot be removed, the
  next git write in that folder removes the ones still empty with that time (it holds the folder's writer lock, so no
  other tab's write is running).
- **Keep git read-only where the browser would get it wrong.** Before each git write, and again once the locks are
  held: what it cannot read (as below,
  `UNSUPPORTED`), an index of version 4 (read as version 3, never written: `READ_ONLY`, reason
  `local-git-read-only`), a sparse checkout (`core.sparseCheckout`, also in `config.worktree`), a file marked
  skip-worktree (`git update-index --skip-worktree`: git hides its changes and refuses to overwrite them, the
  browser's git writes every file), a file marked assume-unchanged (`git update-index --assume-unchanged`: git does
  not look at it, the browser's git would stage and commit its changes with the others and take the mark off every
  file when it writes the index; the message names the mark, `details.problem` too), and a merge, rebase,
  cherry-pick or revert (also a sequence of them) another git program left unfinished (`OPERATION_IN_PROGRESS`: a commit would lose its second
  parent). Editing the files is not affected. Fetch, pull and push do not run in local folders (`UNSUPPORTED`, reason
  `local-folder-remote`): the user's usual git tools do that.
- **Name and email in GitEdit.** The repository's own `user.name` and `user.email` win; otherwise the name and email
  saved in the browser (the commit form asks for them, `web.git-identity`), else the signed-in account.
- **Hooks and signing do not run, and the app says so.** `GitIdentity.notRun` tells the commit form that the
  repository has hooks or asks for signed commits; the commit goes ahead without them, as `git commit --no-verify`
  without a signing key would.
- **Files written back as git writes them.** Discard, restore and switching branches write files with git's line
  endings (`toWorktreeEol`: `.gitattributes` per path, nested files and `.git/info/attributes` as `git check-attr`
  reads them, macros (`[attr]`) from the root file and `info/attributes`; for a switch the `.gitattributes` of the
  branch switched to, for discard those of the index, as git reads them for a checkout; `text`, `eol`, `core.autocrlf` (the repository's own, else the detected CRLF checkout) and `core.eol`,
  native CRLF on Windows), and compare files with the index the way git reads them (`fromWorktreeEol`), all checked
  against git in `packages/git/test/web-local-write.test.ts`. Staging converts the same way (`git add`'s rules,
  including the old `crlf` attribute, `text=input` and `text=auto` files whose index blob has CRs, which stay as they
  are), and skips new files the ignore rules match, as `git add` does.
- **Git LFS and other filters.** Files with `filter=lfs` are compared with their pointer (SHA-256 and size): the large
  file desktop git checked out is no change. The browser never stages or writes them (`UNSUPPORTED`, reason
  `local-lfs`). Files any other filter (git-crypt), a `working-tree-encoding` other than UTF-8 or `ident` changes are
  refused the same way (reason `local-filter`): the browser has no filter driver. A switch to a branch whose
  attributes add such files is refused before anything changes.
- **File modes.** The File System Access API cannot make symlinks or set the executable bit. Where git keeps them
  (`core.symlinks`, `core.filemode`; both default to on outside Windows), writing a symlink or an executable file is
  refused (`UNSUPPORTED`, reason `local-file-mode`); on Windows git writes them as plain files too.
- **Refuse what cannot be read.** Before opening, the repo worker inspects the folder (`inspectLocalRepository`): SHA-256,
  reftable, unknown extensions, a split or sparse index, a linked worktree or a submodule's checkout, or a pack over
  the limit do not open; the user gets the reason and the desktop app (`UNSUPPORTED`, `reason: 'local-folder'`).
  Hooks, signing and submodules open (they only matter to writes, or are not shown).
- **Line endings without a question.** Instead of asking how the repository is checked out (the plan's approach), the
  first status looks (and the first git write waits for it): when at least 3 changed files without a `text`, `eol` or
  `filter` attribute (at least 1 on Windows, where Git for Windows sets `core.autocrlf=true`), and at least 80% of
  them, differ from the index only in CRLF, the folder is taken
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
- `core.autocrlf=input` set globally (outside the folder) is not seen: files saved with CRLF since the last commit show
  as changed that git does not show. Line endings `.gitattributes` sets are read per file and are no change.
- The e2e test cannot answer the browser's folder picker (Playwright cancels it), so its stand-in picker returns an
  OPFS folder. Reopening on the next visit has to read the handle back from IndexedDB, so that test is skipped on
  Windows, and CI runs `e2e:webapp` only on Windows: it runs on Linux and macOS machines only. Folders of the computer
  are a different kind of handle, read back from IndexedDB by many web apps; reopening one after a reload is checked by
  hand in Chrome on Windows before the mode loses its Experimental label.
- Desktop git sees the browser's commits at once, and a clean folder after them. The index the browser writes is
  version 2 or 3 without git's extensions and with its own file times (no nanoseconds, uid or dev), so the next
  `git status` on the desktop hashes the files once and refreshes the index.
- Taking the lock stays best effort: in the moment between the check and the create, git can create the same lock;
  the browser then stops before it writes the index or a ref, but files a branch switch already wrote stay written.
- isomorphic-git leaves an empty `[branch "x"]` header in the config when it deletes a branch's settings; git reads it
  as nothing.
- Still not in the browser for local folders: merging branches, resolving conflicts and stashes (F57's web merges,
  not checked against desktop git there yet: `UNSUPPORTED`, reason `local-folder-merge`), fetch, pull and push, staging files a filter changes (Git LFS,
  git-crypt), writing an index of version 4 or a sparse checkout, and any git write while a file is marked
  skip-worktree or assume-unchanged (the browser's index writer does not carry the assume-unchanged mark, so the
  folder stays read-only for git instead). The changes list still shows an edit to a file marked assume-unchanged,
  which git hides; it cannot be staged or committed here.
