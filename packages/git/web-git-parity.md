# Web git parity spike: isomorphic-git on OPFS against the desktop CLI engine

Spike for the web version (D-12, IMPLEMENTATION 3.7 "Web: isomorphic-git plus a sparse partial repo"), run on
13 Dec 2026 with isomorphic-git 1.45.10. It answers: where does isomorphic-git, on the platform `FileSystem` port that
the web app opens on OPFS, behave differently from the desktop CLI engine, and what does it cost in time and memory?
The network is a plain smart-HTTP transport (`git http-backend` answering in-process), so nothing here depends on the
encrypted relay.

## What landed

| Where | What |
| --- | --- |
| `packages/git/src/web/` (`@gitedit/git/web`) | `createIsoGitFs` (isomorphic-git's fs client over `FileSystem`), `detectRenames` and `estimateSimilarity` (a port of git's diffcore-rename and diffcore-delta), `webStatus` (`StatusEntry[]` as the CLI engine returns them, with renames, conflicts, intent-to-add, skip-worktree and nested repositories; it never writes the index), `webStage` and `restoreIndexModes` (keep executable bits and symlinks in the index), `readIndexEntries` / `readIndexConflicts` (our own index reader: v2 to v4 with extended flags) |
| `packages/git/test/web-parity.test.ts` | Both engines on the same `tools/fixture-repo` repositories and small repositories: status, staging, clone, commit, push, merge |
| `packages/git/test/web-renames.test.ts` | `detectRenames` against `git diff -M` on a generated commit with 24 renames of every kind, also at `-M70%`, `-M100%` and with a rename limit |
| `packages/git/test/web-perf.test.ts` | Opt-in timings and memory (`GITEDIT_PERF=1`) |
| `packages/git/test/helpers/http-backend.ts` | The in-process smart-HTTP transport (an isomorphic-git `HttpClient` that runs `git http-backend`) |

isomorphic-git is a dependency of `@gitedit/git` only through the `./web` entry, so the desktop app never bundles it.

## Parity: what matches git, and what had to be fixed

Everything below is compared with real git on the same repository by the tests.

| Area | Result |
| --- | --- |
| Clone over smart HTTP | Same refs and the same tree as `git clone`; `git status` is clean and `git fsck --strict` passes on the result. Two requests (protocol v1). |
| Commit | Byte-identical commit (same object id) as git for the same change, author, time and message. |
| Push | `git fsck --strict` passes on the remote; the branch points at the pushed commit. |
| Status | Identical `StatusEntry` lists, blob ids included, on the Changes board fixture, with `--all-statuses` (M, A, D, R), on every index/worktree combination (staged and unstaged edits, staged edit reverted on disk, deleted from the index but still on disk, added then edited, added then deleted, exact and edited renames, untracked files, files in ignored folders), on an unborn branch, during a merge, for every conflict kind (UU, AA, DU, UD), for intent-to-add files (also deleted, and over a file removed from the index), skip-worktree entries and nested repositories (also a `.git` folder that is no repository). With `ignored: true` the list matches `git status --ignored=matching` (ignored folders once). The ignore rules are read by the engine itself (`ignore.ts`), not by isomorphic-git, and give what `git check-ignore` gives for generated ignore files (nested files, `!`, folder-only lines, `info/exclude`, `core.ignorecase`); a line of `.gitignore` cannot hold status up (review R3-13). An ignored file taken out of the index (`git rm --cached`) is a staged deletion only, as in git, and not a new file as well. `core.ignorecase` is read from the repository's settings: isomorphic-git writes `true` into every repository it makes, so in a web clone the rules match whatever the case (as on Windows and macOS, and as before the engine read the rules itself); a folder of the computer has what its git wrote, so on Linux the case counts there, as it does for git. Where the engine differs from git on purpose: an ignore file is read up to a megabyte and a line up to 4,096 bytes (git has no bound, and takes seconds for a line of a megabyte); what is over is not used, which lists a file more and never one fewer. A pattern that git versions read differently (`**` right after a plain start, `/build**`) is read as git since late 2025 reads it; git 2.43 ignores more paths with it. |
| Rename detection | Identical pairs and scores to `git diff -M` (git 2.33+ rules: exact, same file name at 75%, then the 4-candidates-per-file matrix at 50%), including CRLF, binary and empty files; also at `-M70%`, `-M100%` and with a rename limit (`-l`). |
| Merge (dry run) | Same conflicted files as `git merge-tree` on the Merge board fixture; same tree id for a clean merge. |

Fixed in the web layer, because isomorphic-git gets them wrong:

1. **No rename detection.** isomorphic-git has none; `detectRenames` ports git's own algorithm, so scores match to the
   percent. Note for later ports: a CRLF's CR is skipped in text files but still counts in the size, and git before
   2.44 ignored the last chunk of a file that ends without a newline (`legacyLastChunk` gives those scores; the tests
   pick it from the installed git's version).
2. **Conflicts are invisible.** isomorphic-git's index walker returns the stage 1 (merge base) blob of a conflicted
   file as if it were staged, so it shows as "modified". `webStatus` reads stages 1 to 3 from the index file itself.
3. **Executable bits and symlinks are lost.** OPFS and the `FileSystem` port have neither, and isomorphic-git takes
   index modes from the file system: its `add` records every file as `100644`, its status walk does the same when it
   refreshes an entry whose file times changed (in repositories with `core.fileMode=false`, which isomorphic-git's own
   `init` and `clone` set), and its checkout records a symlink (written as a file holding its target) as a plain file.
   `webStatus` never writes the index, `webStage` keeps the mode the index had (for a resolved conflict, ours, as
   `git add`), and `restoreIndexModes` sets the commit's modes after isomorphic-git's checkout or stash, only on
   entries that still hold the commit's blob. Entries fixed this way have no file times, so status hashes those few
   files each time.
4. **Index flags and nested repositories.** isomorphic-git's walker shows an intent-to-add entry (`git add -N`) as a
   staged empty file and a skip-worktree entry (sparse checkout, which the sparse layer will use) as deleted when it
   is not on disk, and walks into a repository inside the worktree; `webStatus` reports all three as git does.
5. **Adapter details** isomorphic-git relies on: Node-style error codes (`ENOENT`, `EEXIST`, `EISDIR` for a ref name
   that is also a folder of refs, `ENOTEMPTY`), `EEXIST` when its parallel checkout creates the same folder twice, and
   `readlink`/`symlink` being present. Staging a folder is refused: isomorphic-git's `remove` would drop every file
   under it from the index.

## Writes in the browser (phase 3)

`createWebRepoWriter` (`packages/git/src/web/writer.ts`) is the repo worker's git write path, with the CLI engine's
semantics (`packages/git/src/cli/repo.ts`) and isomorphic-git only for objects, refs and packs. Compared with real git in
`packages/git/test/web-writer.test.ts` and through the repo worker in `apps/web/test/repo-write.test.ts`.

| Area | How | Checked against git |
| --- | --- | --- |
| Commit | Trees from the previous commit's trees: only the spine of each changed path is rewritten (`writeTreeOf`), so a commit of one page writes the blob, its trees up to the root and the commit. Message cleanup (`whitespace`) and `--signoff` trailer rules ported. | Same commit id as `git commit -F -` for the same change, time and identity; the same message bytes for the cleanup and sign-off cases. |
| Push | receive-pack with `report-status`; the pack holds only objects the remote lacks: commits between the remote's tip and ours (a painting walk with a day of slack for clock skew) and the trees and blobs they add. Lease and fast-forward checked before anything is sent. | `git fsck` on the bare remote; a one-page commit sends under 2 KB. |
| Fetch and pull | Protocol v2 `fetch` with `haves` and `filter blob:none`: commits and trees only, the blobs of the checkout cone on demand. Pull merges (diff3, line based), fast-forwards or rebases (linear cherry-picks, merges skipped) per `pull.rebase` / `pull.ff`. | Same trees as `git pull` for each strategy; `ff-only` refuses a diverged branch. |
| Switch and pull into a dirty tree | Only changed files are touched; an unstaged edit is carried over or merged into the incoming version; a file whose edit overlaps the incoming change stops everything before any file changes (`MERGE_CONFLICT`, `web-conflict`). | The same files as `git checkout` / `git pull` leave. |
| Unstage, discard, restore | Index entries from HEAD, skip-worktree entries kept. | Same `git status --porcelain` afterwards. |

Not on the web yet (`UNSUPPORTED`, `web-not-yet`): `commit --only`, signed commits (`web-signing`).

## Merges, conflicts and set-aside changes (F57)

The Merge, Changes and Compare screens run on the same writer and reader. The merge is our own (`mergeTreesFull` in
`packages/git/src/web/merge.ts`): git's `ort` order of work, renames from `detectRenames` for the files that need them
(deleted on one side, changed or deleted on the other, `merge.renameLimit` 7000), and each file merged by our port of
git's xdiff `xdl_merge` (`@gitedit/diff/merge3`, level `zealous`) with git's conflict markers and labels. Compared with
real git in `packages/git/test/web-merge.test.ts` (the same `ls-files -s`, files, `MERGE_HEAD`/`MERGE_MSG`/`MERGE_MODE`
and `git status --porcelain` after each step) and through the repo worker in `apps/web/test/repo-write.test.ts`.

| Area | How | Checked against git |
| --- | --- | --- |
| Merge | `merge --no-ff --no-commit`: the merged tree, conflicts as index stages 1 to 3 with markers in the file, `MERGE_HEAD`, `MERGE_MSG` (with `# Conflicts:`), `MERGE_MODE`, `ORIG_HEAD`. Refuses staged changes, edits or untracked files at paths the merge touches, and files or folders in the way of incoming ones. A rename onto a path the other side also fills (an added file, or another rename) merges each side's version first, as merge-ort does, then records an add/add. | Clean, conflicting and `diff3` merges; renames on either side and on both (also to two names, and two files to one name); renames onto an added file; modify/delete, add/add, rename/delete and binary conflicts; up to date; a merge in progress; a dirty tree; an untracked folder in the way. |
| Finish, resolve, abort | Resolve writes the chosen content (or removes the file) and stages it; finish commits with both parents and refuses while conflicts are left; a plain commit also concludes the merge; abort is `git merge --abort`, which refuses when a file was edited again after the merge staged it. | The same tree and parents as `git commit`, `git fsck`; the same status after abort, and the same refusal. |
| Merge preview | `mergeTree` writes nothing: changes, conflicts with hunks, merge base and incoming commits. | `CliRepo.mergeTree` on the same branches. |
| Pull that conflicts | `pull --no-rebase` stops with the merge in progress (`Merge branch '<b>' of <url>`), markers labelled `HEAD` and the fetched commit's id, an empty `MERGE_MODE`. A rebase pull that conflicts still refuses before changing anything (`web-conflict`) and offers a merge instead. | The same markers, message and parents as `git pull --no-rebase`. |
| Set-aside changes (stash) | Git's own format: the W commit (parents HEAD, I and U), `refs/stash` and its reflog, the same messages. Apply restages like `--index` when nothing it touches is staged, else applies like plain `stash apply`; conflicts keep the entry, and the user's version of a binary file both sides changed is written next to it (`name (mine).png`). Drop rewrites the reflog. Switching branch with `localChanges: 'stash'` sets the changes aside, untracked files included. | The same `stash^{tree}`, `^2` and `^3` trees as `git stash push -u`; the same files and index as `git stash apply [--index]`; dropping a middle entry. |
| Line counts | `diffTrees({ numstat })` with our line diff, binary files flagged. | `git diff --numstat` between branches and for the worktree. |

Not covered: directory renames (a file added on one side under a folder the other side renamed stays in the old
folder), criss-cross merges (one merge base is used), `zdiff3` (written as `diff3`), `conflict-marker-size` and merge
drivers from `.gitattributes`, and a file on one side where the other has a folder (refused, `web-file-folder`).

## Gaps that remain

| Gap | Effect | Fix |
| --- | --- | --- |
| `.gitattributes` clean filters (`text`, `eol`) and global or system git config | isomorphic-git applies `core.autocrlf` from the repository's own config only. A file committed with LF that has CRLF on disk under `* text=auto` shows as modified (tested). On OPFS only GitEdit writes files and it keeps line endings, so this matters for imported files and local folder mode. | Normalise on hashing in `webStatus`/`webStage` from `.gitattributes`, as the plan says for local folder mode. |
| Fetch speaks protocol v1 without `filter` | No partial or sparse clone; every clone downloads everything. | The spec's own sparse layer (protocol v2, `filter`, `want <tree>`), unchanged by this spike. |
| Whole packs in memory | See the measurements: memory is about 6 times the pack size while cloning, and reading one small file loads its whole pack. | A pack size limit (read-only above it), the sparse clone (smaller packs), and a pack reader that reads objects by offset from OPFS instead of loading the file. |
| Commit rewrites every tree | isomorphic-git's `commit` builds all trees from the index: about 2 s on 5,000 pages in Chromium. | Done: the web writer rewrites only the spine trees (above). |
| `Buffer` | isomorphic-git uses Node's `Buffer` as a global; the browser bundle needs the `buffer` polyfill set on `globalThis` before the first call. | In the repo worker's entry. |
| No blame, rebase | As the plan says. Blame comes from GitHub's API; rebase needs our own linear cherry-pick. A rebase pull that conflicts offers a merge. | Unchanged. |
| Unicode spelling | The adapter turns every path into NFC (`toRelPath`); a repository with NFD names (committed on macOS) would not match its index. | Keep git's spelling inside the adapter, as the CLI engine does (`#spell`). |
| Index written by desktop git | `webStatus` does not refresh file times (that refresh is what drops modes), so on an index desktop git wrote (local folder mode) every status hashes every file: 2.2 to 2.5 s on 5,000 pages in Node. OPFS repositories are written by isomorphic-git, whose index matches, but a file saved again with the same content is hashed on every status until it is staged. | Our own index refresh that keeps modes (or a patch to isomorphic-git's `insert`), with `index.lock` for local folder mode. |
| Index version 4 | isomorphic-git refuses it (tested); git writes it with `feature.manyFiles`, so it matters in local folder mode. Our own reader handles it. | Read-only until isomorphic-git reads it, as the plan says for local folder mode. |
| Every mode fix rewrites the index | `updateIndex` writes the whole index per entry; fine for a few scripts and symlinks, slow for many. | One batched index write, with the index refresh above. |
| Errors | isomorphic-git and the adapter throw their own errors, not `GitEditError`. | The web engine wraps them in `ErrorCode`s with guided actions, as the CLI engine's `classifyGitFailure`. |

## Local folder mode: the known problems checked again (F59)

The web plan's local folder mode opens a folder of the user's computer that desktop git made and still writes
(File System Access API, Chromium only, experimental; D-61). The plan lists its known problems and asks to check each
again against real git before building on it. `packages/git/test/web-local.test.ts` does, with git 2.43 here and the
git on the maintainer's Windows PC; `apps/web/test/repo-local.test.ts` runs the same cases through the repo worker.

| Known problem (web plan) | Checked against git | What the web app does now |
| --- | --- | --- |
| Line endings: global and system config are out of reach (Git for Windows sets `core.autocrlf=true`) | Confirmed: a checkout made with it is clean to git and fully "modified" to isomorphic-git (20 of 20 files in the test). With `core.autocrlf=true` given to isomorphic-git 1.45.10 the status matches git, files committed with CRLF included (its "safer autocrlf"). `* text=auto eol=crlf` in `.gitattributes`: the same. A file saved with CRLF after a `* text=auto` checkout is a change to git (until staged) but none in `git diff`; the web shows none. | The first status of a folder without its own `core.autocrlf` looks at the changed files: when at least 3 of them, and at least 80% of them, differ from the index only in CRLF (statuses that start meanwhile wait for that look), the setting is added for the browser (`createLocalIsoGitFs`, put before the repository's config, so the repository's own value still wins; never written). `.gitattributes` converting every file adds it from the start. No question asked, unlike the plan (D-61). |
| Name and email from the global config | Out of reach, as expected (the reader sees only the repository's config). | The commit form asks for them and the browser keeps them (`web.git-identity`); the repository's own config wins. |
| No atomic `index.lock` | git refuses to write the index while `index.lock` exists (tested), so a lock the browser holds keeps desktop git out. The File System Access API has no exclusive create: taking the lock is check-then-create, best effort. | Every git write first creates `.git/index.lock` empty (check, then create without writing, so git's own lock is never overwritten), with `HEAD.lock` and the branch's ref lock for a commit and `HEAD.lock` and `config.lock` for a switch, and refuses while another program's exists (`LOCKED`, `local-git-lock`). With the locks held it checks again for an unfinished merge, rebase, cherry-pick or revert. Before every write in `.git` it checks that its locks are still there, empty and with the time it made them and, for the index, that the checksum is the one it last saw (`createLocalIsoGitFs`'s guard). The snapshot reports other programs' `index.lock`, `HEAD.lock` and `config.lock`, not the browser's. |
| Index v3 and v4, split index, reftable, SHA-256 | isomorphic-git 1.45.10 reads index v2 and v3 (unchanged since 1.45). v4: refused by isomorphic-git; our index reader reads it, and rewritten as v3 the status equals git's (tested). Split index (`link` extension), sparse index (`sdir`), SHA-256 and reftable (git 2.45+, skipped where git is older): not readable. Linked worktrees: the git folder is outside the picked folder. | v4 is read as v3 in memory (`indexV4AsV3`) and keeps git read-only (`localGitWriteBlocker`, `READ_ONLY` `local-git-read-only`; editing files still works). The rest does not open, with the reason (`inspectLocalRepository`, `UNSUPPORTED` with `reason: 'local-folder'`). A plain sparse checkout (skip-worktree entries) opens, git read-only. |
| isomorphic-git holds whole packs in memory | As measured above (about 6 times the pack while cloning; the whole pack to read one object). | A folder with a pack over 100 MB (`WEB_MAX_PACK_BYTES`) does not open: even reading would load it whole. |
| Changes made by other programs | `FileSystemObserver` reports created, changed, removed and moved files (Chromium 133+; not covered by a test here: the tests use a stand-in, the Playwright test only opens the folder). | `watchLocalFolder`: the observer, or polling file sizes and times every 2 s (not `.git/objects`, `.git/logs`, `node_modules`). Working tree changes go to the watches; git folder changes become `repo-change` with a fresh snapshot. |
| Hooks, credential helpers, commit signing | Not available in the browser, as planned. | Detected (`.git/hooks`, `core.hooksPath`, `.husky`, `.pre-commit-config.yaml`, `commit.gpgsign`); commits go ahead without them and `GitIdentity.notRun` tells the commit form. |

The write phase (D-61), tested against git in `packages/git/test/web-local-write.test.ts` and through the repo worker in
`apps/web/test/repo-local.test.ts`:

| Write | Checked against git | What the web app does |
| --- | --- | --- |
| `.gitattributes` per path | `createAttributeReader` gives what `git check-attr text eol filter` gives: nested files, anchored and basename patterns, `binary`, `!attr`, `.git/info/attributes`, macros (`[attr]`, ignored in nested files, in git's order), patterns in double quotes, a line with an attribute name git does not take (dropped whole), CR, a byte order mark and NUL as `attr.c` reads them (`web-attr-lines.test.ts`); the old `crlf` attribute, `text=input` and `text=input eol=crlf` through the checkout and add matrices below. | Read afresh for each git write; a switch reads the branch switched to's `.gitattributes`, as git does (checked: a branch adding `*.txt eol=crlf` checks out CRLF). Status shows no change for files that differ from the index only in line endings the attributes set. Where git versions give different answers the reader says `unknown` and the file is neither staged nor written: a pattern with `**` right after a plain start (`/secrets** filter=git-crypt`: git before late 2025 reads "any folders", git since reads a `*`), a line that names a `builtin_` attribute, and every path below an attributes file over a megabyte or one that could not be read. |
| Files written back (discard, restore, switching branches) | `toWorktreeEol` gives git's checkout bytes for LF, CRLF, mixed, lone-CR, binary and unterminated files under `core.autocrlf` true, input and false, `core.eol` crlf and lf, and eight attribute sets. | The repository's `core.autocrlf`, else the detected CRLF checkout; native CRLF on Windows. |
| Files compared with the index | `fromWorktreeEol` gives the blob `git hash-object --path` makes, for the same matrix. | A file that differs from the index only as git reads it is no uncommitted change in the way of a switch. |
| Staging | The index after staging equals the index `git add` makes of the same edits (`text=auto`, `-text`, `eol=crlf`, `-crlf`, `text=input`, a `text=auto` file committed with CRLF, new files), in a CRLF checkout; ignored new files are skipped. | Cleans each file with `fromWorktreeEol` and writes the blob and index entry itself (isomorphic-git's `add` converts with `core.autocrlf` only). |
| Commits in a CRLF checkout | The commit's blobs are LF, `git status` (with `core.autocrlf=true`) is clean afterwards, `git fsck --strict` passes, the config is byte for byte unchanged. | |
| Deleting a branch | `git config` no longer lists the branch's settings; the added `core.autocrlf` never reaches the config. | Holds `packed-refs.lock` and `config.lock` too. |
| Git LFS and other filters | | The large file is compared with its pointer (SHA-256, size); staging or writing one is refused (`local-lfs`). Files another filter (git-crypt), a non-UTF-8 `working-tree-encoding` or `ident` changes are refused too (`local-filter`), also when the branch switched to adds the rule. |
| Symlinks and executable files | | Not written where `core.symlinks` or `core.filemode` is on (default outside Windows): `local-file-mode`. |
| Locks left behind | | Recorded in app data while held; the next git write removes those still empty with the time the browser made them. |

Not supported: fetch, pull and push in local folders, filtered files, writing an index of version 4, and our own index refresh so a desktop index does not hash every
file on each status.

## Measurements

Linux container, isomorphic-git 1.45.10, git 2.43 (the parity tests also pass on Windows with git 2.49). Node runs use the adapter over a Node `FileSystem`; Chromium runs use
the adapter over a minimal OPFS `FileSystem` (sync access handles, in a dedicated worker), served the repository over
local HTTP. Numbers are from single runs and show orders of magnitude; memory is sampled (every 5 ms in Node, every
50 ms for Chromium's processes), so short peaks can be higher.

**5,000 pages (`--pages 5000`, 5,251 files):**

| | git CLI | isomorphic-git, Node | isomorphic-git, Chromium OPFS |
| --- | --- | --- | --- |
| Status | 13 to 21 ms | 2.2 to 2.5 s on git's index (never matches the port's stats, so every file is hashed); 0.54 to 0.58 s on an index isomorphic-git wrote | 1.1 to 1.7 s (index isomorphic-git wrote) |
| Clone | 0.28 s | 7.5 s | 23 s: fetch 0.9 s, checkout 22.5 s (about 4 ms per file) |
| Commit one edited page | | | add 55 ms, commit 2.1 s |
| Memory | | | Chromium about 600 MB above idle during clone and status |

**Large packs (incompressible 2 MB files):**

| Pack | Clone, Node: peak array buffers | Read one small file, fresh cache, Node | Clone, Chromium: time, memory above idle | Read a tree, fresh cache, Chromium |
| --- | --- | --- | --- | --- |
| 50 MB | 312 MB | 154 ms, 49 MB | 7 s, 60 MB | 161 ms |
| 200 MB | 1.2 GB | 631 ms, 200 MB | 15 s, 1.2 GB | 0.7 s |
| 400 MB | | | 35 s, 2.5 GB | 1.4 s |

What this means for the plan:
- The repository must not be opened whole: a 400 MB pack already needs 2.5 GB in the tab. The sparse clone and a pack
  size limit (read-only above it, as planned for local folder mode) are required for the first web version, not later.
- Checkout dominates the first open (22 of 23 s): the `FileSystem` on OPFS needs batched writes and cached folder handles,
  and the sparse cones keep the file count down.
- Status at 1 to 2 s on 5,000 pages confirms the plan's dirty-path journal: the app is the only writer to OPFS, so it can
  track what changed instead of walking everything; the full walk runs in the background.

## How to rerun

```sh
pnpm vitest run --project git web-parity web-renames          # parity, part of pnpm test
GITEDIT_PERF=1 pnpm vitest run --project git web-perf          # Node timings and memory
```

The Chromium OPFS measurement was a one-off script (a Playwright page that runs the adapter, `webStatus` and
isomorphic-git in a worker over OPFS); it belongs in the web app's Playwright suite once `platform-web` has its OPFS
`FileSystem`.
