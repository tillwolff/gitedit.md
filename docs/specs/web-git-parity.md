# Web git parity spike: isomorphic-git on OPFS against the desktop CLI engine

Spike for the web version (D-12, IMPLEMENTATION 3.7 "Web: isomorphic-git plus a sparse partial repo"), run on
13 Dec 2026 with isomorphic-git 1.45.10. It answers: where does isomorphic-git, on the platform `FileSystem` port that
the web app opens on OPFS, behave differently from the desktop CLI engine, and what does it cost in time and memory?
The network is a plain smart-HTTP transport (`git http-backend` answering in-process), so nothing here depends on the
encrypted relay.

## What landed

| Where | What |
| --- | --- |
| `packages/git/src/web/` (`@gitedit/git/web`) | `createIsoGitFs` (isomorphic-git's fs client over `FileSystem`), `detectRenames` and `estimateSimilarity` (a port of git's diffcore-rename and diffcore-delta), `webStatus` (`StatusEntry[]` as the CLI engine returns them, with renames and conflicts), `webStage` (keeps executable bits), `readIndexEntries` / `readIndexConflicts` (index v2 to v4) |
| `packages/git/test/web-parity.test.ts` | Both engines on the same `tools/fixture-repo` repositories: status (5 scenarios), clone, commit, push, merge |
| `packages/git/test/web-renames.test.ts` | `detectRenames` against `git diff -M` on a generated commit with 24 renames of every kind |
| `packages/git/test/web-perf.test.ts` | Opt-in timings and memory (`GITEDIT_PERF=1`) |
| `packages/git/test/helpers/http-backend.ts` | The in-process smart-HTTP transport (an isomorphic-git `HttpClient` that runs `git http-backend`) |

isomorphic-git is a dependency of `@gitedit/git` only through the `./web` entry, so the desktop app never bundles it.

## Parity: what matches git, and what had to be fixed

Everything below is compared with real git on the same repository; every row is a test.

| Area | Result |
| --- | --- |
| Clone over smart HTTP | Same refs and the same tree as `git clone`; `git status` is clean and `git fsck --strict` passes on the result. Two requests (protocol v1). |
| Commit | Byte-identical commit (same object id) as git for the same change, author, time and message. |
| Push | `git fsck --strict` passes on the remote; the branch points at the pushed commit. |
| Status | Identical `StatusEntry` lists, blob ids included, on the Changes board fixture, with `--all-statuses` (M, A, D, R), on every index/worktree combination (staged and unstaged edits, staged edit reverted on disk, deleted from the index but still on disk, added then edited, added then deleted, exact and edited renames, untracked, ignored folders and files), on an unborn branch, during a merge and for every conflict kind (UU, AA, DU, UD). |
| Rename detection | Identical pairs and scores to `git diff -M` (git 2.33+ rules: exact, same file name at 75%, then the 4-candidates-per-file matrix at 50%, `diff.renameLimit` 1000), including CRLF, binary and empty files. |
| Merge (dry run) | Same conflicted files as `git merge-tree` on the Merge board fixture; same tree id for a clean merge. |

Fixed in the web layer, because isomorphic-git gets them wrong:

1. **No rename detection.** isomorphic-git has none; `detectRenames` ports git's own algorithm, so scores match to the
   percent. Note for later ports: git ignores the last chunk of a file that ends without a newline (it counts only in
   the size), and a CRLF's CR is skipped in text files but still counts in the size.
2. **Conflicts are invisible.** isomorphic-git's index walker returns the stage 1 (merge base) blob of a conflicted
   file as if it were staged, so it shows as "modified". `webStatus` reads stages 1 to 3 from the index file itself.
3. **Executable bits are lost.** OPFS and the `FileSystem` port have no executable bit, and isomorphic-git's `add`
   then records every file as `100644`. `webStage` keeps the mode the index had (git's `core.fileMode=false`).
4. **Adapter details** isomorphic-git relies on: Node-style error codes (`ENOENT`, `EEXIST`, `ENOTEMPTY`), `EEXIST`
   when its parallel checkout creates the same folder twice, and `readlink`/`symlink` being present (a symlink is
   checked out as a file holding its target, as git does without symlink support).

## Gaps that remain

| Gap | Effect | Fix |
| --- | --- | --- |
| `.gitattributes` clean filters (`text`, `eol`) and `core.autocrlf` | A file committed with LF that has CRLF on disk shows as modified (tested). On OPFS only GitEdit writes files and it keeps line endings, so this matters for imported files and local folder mode. | Normalise on hashing in `webStatus`/`webStage` from `.gitattributes`, as the plan says for local folder mode. |
| Merge without rename detection | A page renamed on one branch and edited on the other is a delete/modify conflict on the web, but merges cleanly with git (tested). The fixture's history has exactly this rename (`guides/setup.md` to `guides/local-development.md`). | Our own merge on top of `detectRenames` (match renames between base and each side, then merge the paired blobs with isomorphic-git's `mergeFile`). Needed before the Merge screen ships on the web. |
| Fetch speaks protocol v1 without `filter` | No partial or sparse clone; every clone downloads everything. | The spec's own sparse layer (protocol v2, `filter`, `want <tree>`), unchanged by this spike. |
| Whole packs in memory | See the measurements: memory is about 6 times the pack size while cloning, and reading one small file loads its whole pack. | A pack size limit (read-only above it), the sparse clone (smaller packs), and a pack reader that reads objects by offset from OPFS instead of loading the file. |
| Commit rewrites every tree | `commit` builds all trees from the index: about 2 s on 5,000 pages in Chromium. | Build trees from the previous commit's trees and rewrite only the changed paths (the spec's "rewrite the spine trees"). |
| `Buffer` | isomorphic-git uses Node's `Buffer` as a global; the browser bundle needs the `buffer` polyfill set on `globalThis` before the first call. | In the repo worker's entry. |
| No blame, rebase, `merge-tree` | As the plan says. Blame comes from GitHub's API; rebase needs our own linear cherry-pick. | Unchanged. |
| Unicode spelling | The adapter turns every path into NFC (`toRelPath`); a repository with NFD names (committed on macOS) would not match its index. | Keep git's spelling inside the adapter, as the CLI engine does (`#spell`). |

## Measurements

Linux container, isomorphic-git 1.45.10, git 2.43. Node runs use the adapter over a Node `FileSystem`; Chromium runs use
the adapter over a minimal OPFS `FileSystem` (sync access handles, in a dedicated worker), served the repository over
local HTTP. Numbers are from single runs and show orders of magnitude; memory is sampled (every 5 ms in Node, every
50 ms for Chromium's processes), so short peaks can be higher.

**5,000 pages (`--pages 5000`, 5,251 files):**

| | git CLI | isomorphic-git, Node | isomorphic-git, Chromium OPFS |
| --- | --- | --- | --- |
| Status | 13 to 16 ms | 2.1 s first (git's index never matches the port's stats, so every file is hashed), then 0.55 s | 1.1 to 1.7 s |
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
