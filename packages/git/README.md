# @gitedit/git

The git layer: `GitEngine`/`Repo` interfaces and every result type the app shows, the git CLI driver (desktop; runs
in the host utility process on a `ProcessRunner` port), status helpers and the `GitProvider` contract (D-11 to
D-13). **Status: the desktop CLI engine is implemented and integration-tested against real git (Windows, git
2.52), with the bundled dugite-native git as the fallback; the GitHub provider is deferred. The web engine has its
first building blocks (`./web`, isomorphic-git), parity-tested against the CLI engine
([web git parity spike](../../docs/specs/web-git-parity.md)), plus a sparse clone over git's smart HTTP protocol v2
the reads of the web app's repositories (D-60) and their writes (`createWebRepoWriter`: commit, branches, switch, fetch,
pull, push, merges of branches with conflicts resolved in the browser, stashes).**

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/types.ts` | `Oid`, `Rev`, `INDEX_REV`, `WORKTREE_REV`, `GitCapabilities`, `RepoLocation`, `GitInstallation`, `HeadState`, `UpstreamState`, `OperationState` (merge/rebase/cherry-pick in progress), `RepoSnapshot`, `RepoChange`, `GitDirEvent`, `StatusEntry`, `FileChange`, `CommitInfo`, `BranchInfo`, `TagInfo`, `ConflictEntry`, `RemoteOp`, commit/checkout/fetch/pull/push results, `MergeTreeResult`, `MergeStartResult`, `StashEntry`, `BlameRange`, `Page<T>`, `GitIdentity` |
| `src/repo.ts` | `GitEngine` (`probe`, `discover`, `init`, `clone`, `open`), `LogOptions`, `Repo` (snapshot, status, stage/unstage/discard, commit, branches, checkout, fetch/pull/push, `deleteRemoteBranch`, log with rename following or over every branch, remote branch and tag (`allRefs`, `order: 'date'`; the git graph, FR-GIT-16), readBlob, diff, mergeTree, merge start/abort/continue, conflicts, stash, blame, `onDidChange`) plus optional extras (`restore`, `stashApply`, `stashDrop`, `remoteUrl`, `logPage`, `ingestGitDirEvents`, `refresh`, `pruneWorktrees`, `worktrees`) |
| `src/status.ts` | `statusLetter`, `STATUS_LETTER_LABEL` (M/A/D/R/U), `hasStagedChanges`, `hasUnstagedChanges` |
| `src/provider.ts` | `GitProvider`, `PullRequest`, `BranchPolicy`, `parseGitHubRemote`, `githubCompareUrl` (MergeStart "Open pull request"), `createGitHubProvider` (deferred) |
| `src/cli.ts` | Public surface of the CLI driver (re-exports `src/cli/*`) |
| `src/cli/engine.ts` | `createCliGitEngine(options)`: probe, capabilities, discover, init, clone (Task), open |
| `src/cli/repo.ts` | `CliRepo implements Repo`: every repository operation, write queue, network lane, hooks via trace2 |
| `src/cli/exec.ts` | `GitExecutor`: stable flags/env, lock retry with backoff, streaming stderr, cancel; `GIT_STABLE_ENV`, `GIT_STABLE_CONFIG` (also `core.longpaths=true`: paths beyond Windows' MAX_PATH, NFR-10) |
| `src/cli/catfile.ts` | `CatFileReader`: one long-lived `cat-file --batch-command --buffer`, pipelined, closed after 10 s idle |
| `src/cli/parsers.ts` | Pure parsers: `parseStatusV2`, `parseRawDiff` (+numstat), `parseLog`, `parseForEachRef`, `parseTags`, `parseLsFilesStage`, `parseLsTree`, `parseMergeTree`, `parsePushPorcelain`, `parseFetchPorcelain`, `parseProgressLine`, `parseStashList`, `parseBlamePorcelain`, `parseGitVersion` |
| `src/cli/errors.ts` | `classifyGitFailure` (stderr → `ErrorCode`), `gitFailure` (typed error with `details.stderr` ≤ 4 KB, `exitCode`, and `details.reason` where one code has causes that need different help: `CONFIG_INVALID` `identity` for a missing name or email). Fetch, pull and push in a repository without any remote reject `NO_UPSTREAM` with `details.reason: 'no-remote'` |
| `src/cli/refname.ts` | `branchNameProblem` (`check-ref-format --branch` rules, no spawn) |
| `src/cli/discovery.ts` | `probeGitInstallation` (finding git), `BundledGit`, `bundledGitLayout`, `isBundledGit`, `gitEnv` (the git that ships with the app), `wellKnownGitPaths`, `cliCapabilities`, `MIN_GIT_VERSION` (2.39), `isGitProgramName` and `checkChosenGit` (a git program chosen in Settings: named `git.exe` / `git`, runs as git, new enough; `GIT_NOT_FOUND` / `GIT_TOO_OLD`) |
| `src/cli/changes.ts` | Change detection logic: `classifyGitDirPath`, `classifyGitDirEvents` (pure), `RepoChangeTracker` (debounce, own-op buffering, fingerprint diff), `toGitDirPath` |
| `src/web/fs.ts` | `createIsoGitFs`: isomorphic-git's fs client over a platform `FileSystem` (OPFS on the web); Node error codes, no modes or symlinks |
| `src/web/similarity.ts` | git's similarity estimate (diffcore-delta: chunk hashes, `estimateSimilarity`, `MAX_SCORE`) |
| `src/web/renames.ts` | `detectRenames`: git's rename detection (exact, same file name, score matrix), same pairs and scores as `git diff -M` |
| `src/web/status.ts` | `webStatus`: `StatusEntry[]` on isomorphic-git, as the CLI engine returns them (renames, conflicts, intent-to-add, skip-worktree, nested repositories, untracked, ignored); never writes the index |
| `src/web/stage.ts` | `webStage`: isomorphic-git's add/remove that keeps executable bits and symlinks on a file system without them, asks the engine's own ignore reader for a file new to the index (isomorphic-git's is not run: `force`) and refuses a path in a git folder itself (`INVALID_PATH`); `restoreIndexModes` after a checkout |
| `src/web/index-file.ts` | `readIndexEntries`, `readIndexConflicts`, `writeIndexFile`: the git index file (v2 to v4, extended flags; isomorphic-git itself reads only v2 and v3), for what isomorphic-git hides; `indexV4AsV3` (a v4 index as v3, for reading only) and `indexFileInfo` (version, extensions, whether an entry is marked skip-worktree or assume-unchanged) |
| `src/web/local.ts` | The local folder mode (D-61, F59): `inspectLocalRepository` (what isomorphic-git cannot read in a folder desktop git made: SHA-256, reftable, split or sparse index, linked worktrees, packs over the limit; limits: hooks, signing, submodules), `createLocalIsoGitFs` (index v4 read as v3, `core.autocrlf` added for the browser and never written back, writes refused or checked by the write phase's guard), `localGitWriteBlocker` (what keeps git read-only there: index v4, a sparse checkout, a file marked skip-worktree or assume-unchanged, an unfinished merge), `lineEndingOnlyChanges` / `looksLikeCrlfCheckout` (a `core.autocrlf=true` checkout) |
| `src/web/attributes.ts` | `.gitattributes` per path (nested files and `info/attributes`, as `git check-attr`; lines read as git's `attr.c` reads them: patterns in double quotes, a line with an attribute name git does not take dropped whole, git's order of macros; `unknown` for a path where git versions read a pattern differently, and below a file over a megabyte, so `needsFilter` answers `'unknown'` and the file is neither staged nor written), git's line-ending rules on checkout and add (`toWorktreeEol`, `fromWorktreeEol`: `text`, `eol`, `core.autocrlf`, `core.eol`), Git LFS pointers (`lfsPointerMatches`), files a filter changes (`needsFilter`); the writer's `worktreeFilters` in a local folder, staging included (D-61) |
| `src/web/wildmatch.ts` | The patterns of `.gitattributes` matched as git matches them (`wildmatch.c`: bytes, `**`, sets, POSIX classes, `core.ignorecase`), without a regular expression: a match takes at most pattern length times path length steps (a run of `**/` counts once, a set is a table of 256 bits, a match allocates nothing), so a repository's pattern cannot freeze the worker (review R3-8). Checked against `git check-attr` in `test/web-wildmatch.test.ts` |
| `src/web/path-pattern.ts` | One line's pattern as git's `dir.c` holds and matches it, above `wildmatch.ts`: a name without wildcard compared byte by byte, `*.ext` with the end of the name, the plain start of a path pattern first, the matcher compiled when a path first gets that far (50,000 lines cost a look at one byte each). `matchesPathPattern` and `matchedBeforeGitFix`: the two readings of `**` right after a plain start (`/secrets**`), which git changed in late 2025 |
| `src/web/ignore.ts` | `.gitignore` for the web engine as git reads it (`createIgnoreReader`: the nearest file first, the last matching line, `!`, folder-only lines, `.git/info/exclude`, nothing below an ignored folder), matched with `wildmatch.ts` and read once per status or add. In place of isomorphic-git's `isIgnored`, which makes a regular expression of every line: one line of a repository's `.gitignore` held status up for minutes as soon as there was a new file (review R3-13). Checked against `git check-ignore` in `test/web-ignore.test.ts`. Bounds git does not have (`test/web-pattern-bounds.test.ts`): a file is read up to a megabyte and a line up to 4,096 bytes; what is over is not used and ignores nothing (a too long `!` line or a too large file takes every path below it back in), so the reader fails open: a file more is listed, never one fewer. A pattern git versions read differently (`/secrets**`) is read as git since late 2025 reads it, which ignores fewer paths |
| `src/web/git-bool.ts` | `gitTrue`: a setting's value as git reads a boolean (`true`, `yes`, `on`, every number but 0), for `core.ignorecase`, `core.autocrlf` and the other settings a folder of the computer brings |
| `src/web/remote.ts` | Git's smart HTTP protocol v2 over an isomorphic-git `http` plugin: `ls-refs` and `fetch` with `filter blob:none` and wants by blob id, a pack size limit, progress |
| `src/web/sparse-clone.ts` | `sparseClone`: a partial clone of one branch with only the blobs under the chosen folders (the docs root), as promisor packs, the rest of the tree marked skip-worktree in the index; `TOO_LARGE` past the pack limit, `CANCELLED` on abort |
| `src/web/objects.ts` | Object helpers of the writer: tree reading and diffing, `writeTreeOf` (rewrites only the trees along changed paths), `commitsBetween` (a painting walk), `isAncestor`; `listRemotes` (the remotes by name, for the reader and the writer: not the `[remote]` section without a name that holds `remote.pushDefault`) |
| `src/web/merge.ts` | `mergeContent` / `mergeText` (git's xdiff merge from `@gitedit/diff/merge3`, git's markers) and `mergeTreesFull` (git's merge of two trees with rename detection: rename/rename, rename/delete, modify/delete, add/add, binary conflicts) |
| `src/web/operation.ts`, `src/web/stash.ts` | `readOperation` and `conflictsOf` (operations in progress and conflict entries from git's state files and index stages); `readStashes`, `storeStash`, `dropStash` (`refs/stash` and its reflog) |
| `src/web/fetch.ts`, `src/web/push.ts` | `webFetch` (protocol v2 with `haves` and `filter blob:none`, refs, prune, `FETCH_HEAD`) and `webPush` (receive-pack with only the objects the remote lacks, lease and fast-forward checks, `report-status`) |
| `src/web/writer.ts` | `createWebRepoWriter`: the web app's git writes with the CLI engine's semantics (stage, unstage, discard, restore, commit with git's message cleanup and sign-off, branches, switch carrying edits, fetch, pull by merge, fast-forward or rebase, push, delete a remote branch); `cleanupMessage`, `appendSignoff`, `lineStat` |
| `src/web/reader.ts` | `createWebRepoReader`: the reads of a read-only web repository (snapshot, status via `webStatus`, index entries, blobs at a revision with missing blobs fetched when online, log (following one path across renames, as `log --follow`), tree diffs with renames, merge base, branches, tags, remotes, config) |
| `src/hosts/` (`./hosts`) | Signing in to git hosts, shared by the desktop's main process and the web app's repo worker (both pass a `fetch`: Node's, or the relay's over in-browser TLS): `runDeviceFlow` and `refreshGitHubToken` (GitHub's device flow, `github-device-flow.ts`), `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_SLUG`, `gitHubAppConfig` (`github-app.ts`), `checkGitHubToken` (`/user`, `github-user.ts`), and for tokens (`token-hosts.ts`) `TOKEN_HOSTS` (GitHub, GitLab.com, Bitbucket, Azure DevOps, Codeberg), `tokenHostOfUrl`, `cleanToken`, `basicAuthHeaders` (each host's user name) and `checkHostToken` (GitLab's and Codeberg's user API); `withoutUrlCredentials` (`remote-url.ts`): a remote's address without a password, and for http(s) without the user name, as the desktop's host and the web app's repo worker hand it to the window and as the web engine writes it into a pull's merge message (NFR-07); nothing of an address over `MAX_SHOWN_ADDRESS` (4,096 characters) |
| `src/cli/askpass.ts` | Askpass bridge pieces: `parseAskpassPrompt`, `answerAskpass`, `handleAskpassRequest`, `ASKPASS_CLIENT_SOURCE`, `askpassLauncherScript`, `askpassEnv` |

## Layering

Depends on `@gitedit/platform` and `@gitedit/text`; `./web` also on `@gitedit/diff` and `isomorphic-git` (pinned; it needs a `Buffer`
polyfill on `globalThis` in browsers). DOM-free and Node-free: the CLI driver only talks to a
`ProcessRunner` and `FileSystem`s opened on host directories (git dirs, worktree), so it unit-tests with fake runners
and runs in the host. Only `test/` imports `node:*`.

## Composing it (desktop host)

```ts
import { createCliGitEngine } from '@gitedit/git';
import { createNodeFileSystem, createNodeProcessRunner } from '@gitedit/platform-node';

const engine = createCliGitEngine({
  runner: createNodeProcessRunner({ loginShellPath: true }),
  openFileSystem: (root) => createNodeFileSystem({ root }), // git dirs, worktree, hooks dir (required by open())
  gitPath: chosen?.path,                                     // optional: the git chosen in Settings, checked by checkChosenGit; wins over PATH
  bundledGit: bundledGitLayout(gitDir, 'win', 'x64') ?? undefined, // optional: the git that ships with the app, tried last
  os: 'win',                                                 // well-known locations + macOS xcode-select guard
  cwd: app.getPath('userData'),                              // absolute cwd for probe/discover/init/clone
  env: askpassEnv({ ... }),                                  // optional askpass bridge (below)
});
const install = await engine.probe();       // { path, version, source, supported, display: 'git 2.52.0 (system)', bundledFallback: 'available' }
const location = await engine.discover(folder); // null if not a repository
const repo = await engine.open(location!);  // CliRepo
repo.onDidChange((e) => ...);               // RepoChange (kinds, snapshot, ownOperation)
watcher.onGitDirEvents((events) => repo.ingestGitDirEvents(events)); // absolute paths, `.git/…` or git-dir-relative
```

`ProcessRunner` contract details the driver relies on: `run` resolves with any exit code, spawn failures reject
(`NOT_FOUND` → `GIT_NOT_FOUND`), aborting kills the process tree and rejects `CANCELLED`, `spawn` streams stdout bytes
and stderr text. `test/helpers/node.ts` has a small reference implementation (taskkill `/T /F` on Windows).

## Rules implemented (IMPLEMENTATION 3.7)

- **Finding git:** the program chosen in Settings (`gitPath`; the desktop host checks it with `checkChosenGit` before it
  keeps it, and never takes it from the renderer) → login-shell PATH (`runner.which`) → well-known locations → `/usr/bin/git` on macOS
  only if `xcode-select -p` succeeds → the git that ships with the app (`bundledGit`, Q-02, F6: dugite-native in the
  desktop app's `resources/git`; `bundledFallback: 'available'`, or `'deferred'` without one). The first git ≥ 2.39
  wins; older ones are returned with `supported: false` and every repository call fails with `GIT_TOO_OLD`.
  Capabilities: `version: "git 2.52.0 (system)"` (`(bundled)` for the bundled one), `lfs` from `git lfs version`.
- **The bundled git** (`BundledGit { path, env }` from `bundledGitLayout(dir, os, arch)`): `<dir>\cmd\git.exe` on
  Windows, `<dir>/bin/git` elsewhere, with the environment it needs away from where it was built (exec path,
  templates; on macOS and Linux its own system config, which includes `/etc/gitconfig`, and on Linux `PREFIX` and its
  certificates unless the user set `GIT_SSL_CAINFO`). It is recognised by its path (`isBundledGit`, without case on
  Windows) wherever it comes from, so an engine for one repository that gets it as `gitPath` still reports it as
  `bundled` and gives every call its environment (`gitEnv`, under the engine's own `env`).
- **Stable output:** every call gets `-c color.ui=never -c core.quotePath=false -c log.showSignature=false`,
  `LANGUAGE=C LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0`; diff/log calls add `--no-ext-diff --no-textconv`.
  All list output is parsed from NUL-separated formats. Log records are split at `\x1e<oid>\0` after the header's
  NUL-terminated fields (`LogRecordSplitter`), so a `\x1e` inside a commit message never splits a commit.
- **Environment:** `GIT_SCRUBBED_ENV` removes `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`,
  `GIT_OBJECT_DIRECTORY`, `GIT_NAMESPACE`, … and `GIT_TRACE*` from every call: a host started from a git hook or a
  shell with `GIT_DIR` exported must never discover, stage or commit into another repository.
- **Concurrency:** one write queue per repository (stage, commit, checkout, merge, stash, resolve, …) and one
  network lane (fetch, push; pull takes both). Reads run in parallel without optional locks (`status` never rewrites
  `.git/index`; tested).
- **Safety:** user paths go through `:(literal)` pathspecs (via `--pathspec-from-file=- --pathspec-file-nul` for
  lists) or after `--`; revisions are validated (`assertSafeRev`: no leading `-`, no whitespace/control chars) and
  passed after `--end-of-options` where the command supports it; branch names are checked with
  `branchNameProblem` plus `git check-ref-format refs/heads/<name>`; remotes must exist in `git remote`.
  `assertSafePath` accepts only canonical RelPaths: no absolute paths (`/x`, `C:/x`, `C:x`, `\\server\share`), no
  backslashes (on Windows `..\x` would escape the worktree), no `.`/`..`/empty segments, no NUL/newline and no `.git`
  segment (also `.GIT`, `.git.`, `git~1`), so nothing outside the worktree or inside a git dir is ever written or
  staged (`INVALID_PATH`). Untracked moves never replace an existing file (`ALREADY_EXISTS`).
- **Unicode spelling:** RelPaths are NFC; git stores names byte-exact, so commits made on macOS may hold NFD names.
  Commands that accept unmatched pathspecs (status, diffs, log, ls-files) get both spellings; commands that need an
  exact path (add, restore, rm, clean, mv, checkout-index, commit `--only`, blame, `rev:path`, `log --follow`) get
  git's own spelling, looked up in the index/worktree and the tree (`CliRepo.#spell`, also for mixed NFD folder +
  NFC file). FileSystem calls keep the NFC RelPath (the host FS finds NFD names itself).
- **Long path lists:** Windows limits a command line to 32,767 characters. Lists go through stdin
  (`--pathspec-from-file`) where git supports it (add, restore, rm, commit `--only`); `status`, `clean`, `ls-files`,
  `ls-tree`, `add --refresh` and the diff commands run in groups of ≤ 24,000 characters (`chunkArgs`; renames are then
  only paired within a group).
- **Locks (FR-GIT-12):** a lock another process holds ("Unable to create '…lock': File exists") is retried after
  100/250/500/1000/2000 ms (early when the watcher reports the lock was deleted), then `LOCKED` (retryable,
  `details.lockPath`, `details.attempts`). This happens in `GitExecutor.raw`, so every write is covered, including the
  ones that inspect the exit code themselves (commit, merge, mv, pull, push). Some commands report a held
  `index.lock` only as "could not write index" (`stash push`) or "Unable to write index." (`merge`) (git 2.49 on
  Windows); `CliRepo` passes a `lockHeld` predicate that counts those as a lock only while `<gitdir>/index.lock` exists,
  since they also mean a full disk or missing permissions. Another tool's `git status` holds the lock for a few
  milliseconds, so it is usually gone by then: when git printed the message of the index refresh it starts with (`stash
  push` "error: could not write index", `merge` "fatal: Unable to write index."), the command runs again up to twice
  more (`briefLock`), then fails with git's own message, not `LOCKED`. `stash apply` takes the lock several times (its
  refresh, its merge, putting the staging back); a lock held after its merge left every change staged, and running it
  again kept that staging (B13). So it runs once, on a copy of the index (`GIT_INDEX_FILE`), and the entries it changed
  are written into the index in one `update-index --index-info` afterwards (also after conflicts), which waits for a
  held lock like every write; when that lock outlasts the retries the changes are back in the files, the index as it
  was, and the error (`details.reason` `staging-not-recorded`, `details.conflicts`) says so; the entry stays as a copy
  under a name no flow puts back again. On the copy, the entries of the files the entry changes lose their file
  times, so git compares them by content (the copy is newer than the real index, so git would trust the file times of
  an edit saved at the same moment) and refuses one it would overwrite. `stash push` stores its entry before it resets the working tree (which takes the lock
  again), so it never runs again once that entry exists (`unchanged`); GitEdit then finishes the `clean` and the `reset
  --hard` it left. Its `clean` removes only the new files the entry saved and does not run when it saved none (one
  created since is in no entry; a folder git could not remove, such as a terminal's working directory, stays empty).
  When that fails too (a file open in another app, a lock that outlasts the retries), it writes back what was already
  moved: the new files git's `clean` removed and the tracked files a `reset` that stopped at an open file had put back
  to HEAD (through temporary indexes, so a held `index.lock` does not stop it), and it removes the files that reset
  wrote back although the entry has them as deleted (the old name of a renamed page has no index entry). A new file
  that is in HEAD too (a new page saved under that old name), which the reset overwrote with HEAD's copy, gets the
  entry's content back. It drops the entry once the working tree and index match it (a submodule's own changes, never
  in an entry, do not count; such a new file is compared with the new file the entry saved) and fails
  with nothing moved; if that cannot be done, the error says
  where the changes are (`details.stash`). Other lock-file errors are not
  locks: "Invalid argument" (a ref name the file system cannot store, e.g. `"` on Windows) and a folder/file clash (`a`
  blocks `a/b`) are `INVALID_REF` at once. Locks are never deleted.
- **In-progress operations (FR-GIT-14):** detected from `rebase-merge/`, `rebase-apply/` (+`applying` = am),
  `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `sequencer/`, `BISECT_LOG` in the per-worktree git dir. Sides are
  labelled with branch names (rebase-aware: ours = the `onto` branch, theirs = the rebased branch; merge: from
  `MERGE_MSG`, else the ref pointing at `MERGE_HEAD`); a rebase that stopped names the commit being replayed
  (`incoming` = `REBASE_HEAD`) and its step. `checkout`, `pull`, `merge`, `stashPush` reject
  `OPERATION_IN_PROGRESS`; `conflicts`, `resolve`, `continueOperation`, `abortOperation` stay available.
  `continueOperation` returns `null` only when the operation moved on and stopped again; a continue git refused where
  it stood rejects (a rebase with unstaged changes to tracked files: `DIRTY_WORKTREE` naming them; submodules do not
  count, as in git, since a pull that moves one leaves its checkout behind). When a merge or rebase with set-aside
  changes ends through `continueOperation` or `abortOperation` (a pull's `--autostash`: `rebase-merge/autostash`,
  `MERGE_AUTOSTASH`), git puts them back without their staging; the staging is then put back as after a pull, from the
  autostash commit (what was staged and the HEAD then, so a restart in between does not matter), and an overlap gets
  the stash labels and the `name (mine).ext` copy as in `pull`.
  `startedByGitEdit` comes from an in-memory marker (engine lifetime; nothing is written to the repository), set by
  `merge` and by a `pull` that stops at conflicts (its merge or rebase). It holds the operation's `operationId()`
  (`MERGE_HEAD`; a rebase's `orig-head` and `onto`, which stay the same from one replayed commit to the next) and
  counts only while that operation is in progress: the first `snapshot` or `operation` that finds none, or another
  one, drops it, so one started in another tool is not taken for GitEdit's, also when the host kept the marker while
  the repository was closed or no snapshot saw GitEdit's end.
- **Hooks and signing:** git runs hooks; commit-like commands run with `GIT_TRACE2_EVENT=2` so hook start/exit events
  name the hook (`HOOK_FAILED` with `details.hook` and `details.output`, `CommitResult.hooks`); other stderr lines
  stream to `onOutput`. `push` also runs with trace2 (filtered out of progress and remote messages), so a failing
  `pre-push` hook is `HOOK_FAILED`. `forceWithLease` pushes with `--force-with-lease --force-if-includes`: a fetch
  alone (background fetch) never authorizes overwriting remote commits the branch never integrated; that rejection
  ("remote ref updated since checkout") is `NON_FAST_FORWARD`. `sign: true/false` maps to `-S` / `--no-gpg-sign`, `'config'` follows
  `commit.gpgSign`; signer failures → `SIGNING_FAILED`, including ssh/x509 signers that print only their own stderr
  before "failed to write commit object" and a missing `user.signingKey`. Staging a path matched by `.gitignore`
  stages the others and rejects `INVALID_PATH` with `details.ignored`.
- **Pull strategy (Q-18):** the user's `pull.rebase` / `pull.ff` wins (no strategy flags are passed, so git applies
  exactly their setting); the requested strategy applies only when unset. `PullResult.strategy` is the effective one.
  With `pull.ff=only` on a branch that diverged the pull rejects `NON_FAST_FORWARD` with `details.reason: 'ff-only'`;
  `override: true` applies the requested strategy for that one pull over the setting (the user's choice in the app).
  An unborn branch (a clone of a repository that was empty then) reports the upstream its config names
  (`branch.<name>.remote` / `.merge`; `gone` until fetched, then every commit there is behind), so Pull brings in the
  first commits. Every pull sets the uncommitted changes aside and puts them back (`--autostash`, for every strategy and
  the user's own setting: a merge or fast-forward pull too, as merge.autoStash), so a page staged, or edited where the
  pull changes it, never stops a merge with `DIRTY_WORKTREE`. When the uncommitted changes a pull set aside overlap what it brought, git exits 0
  and leaves the files unmerged with markers: the outcome is `autostash-conflicts` (with `conflicts` and the stash
  entry git kept them in, `autostash`: the new entry git stored as `autostash`, never one another tool pushed
  meanwhile), never a clean `fast-forward` or `rebased`. The staging is put back as the user
  left it after every pull, from the index's tree recorded before it (`write-tree`): `stash apply` keeps it only for
  new files. When the changes go back cleanly it unstages the others; when one overlaps it leaves the ones that went
  back cleanly staged as on disk (it skips its unstage step). The index is then set to the staging merged onto the
  pulled commits as git's apply merged the set-aside changes: merge-ort with the HEAD before the pull as the base, HEAD
  as ours and the staged tree as theirs (`merge-tree --write-tree`, both sides as `commit-tree` commits on the old HEAD,
  since git 2.39 has no `--merge-base`), so the user's config decides as for the apply (`merge.renames`,
  `merge.directoryRenames`) and renames pair as git paired them (merge-ort only looks for the pull's moves among the
  pages the user changed). The files that were not staged are unstaged again, those that were get their staged
  change on the pulled version, at the new path when the pull moved the page or its folder, a staged move
  (`recordMoves`: GitEdit stages its moves) included, and a new page goes where git put it with its folder. Where the
  staged change does not apply, the pulled version is staged (at the user's new path for a page they moved), so the
  change stays unstaged. A new page staged and then deleted on disk (`AD`), which `stash` keeps in its working-tree
  commit, is deleted again where git wrote it back with its staged content (its index entry stays). The files git's
  apply left conflicted (a staged deletion of a moved page, moves to different names on both sides, a page moved into a
  folder the colleague renamed with git's default `merge.directoryRenames=conflict`, an overlap) stay as git left them.
  `conflicts()` gives the files GitEdit's own `stash apply` left unmerged (a pull's
  `autostash-conflicts`, `stashApply`'s `MERGE_CONFLICT`) the labels git wrote on their marker lines (`markerLabels`:
  `Updated upstream` / `Stashed changes`, followed by `:<path>` when the page was moved on one side), so the app tells
  git's markers from a page's own examples. Which files those are is a `StashConflictMarker` per git dir (the files'
  stages, dropped once nothing is unmerged) in the engine's `stashConflicts` (`StashConflictRecords`): a `Map` by
  default, a store in the host's data folder in the desktop app, so they keep their labels after a restart (B4); a
  conflict another tool left with no operation in progress (`merge --squash`, `checkout -m`) has no `markerLabels`, so
  every marker line in it counts. A file both sides changed
  that git cannot combine (an image or another binary file) keeps the pulled version, and the user's is written next
  to it as `name (mine).ext` (`PullResult.copies`), so it is not only in the stash entry; it is read from the
  conflict's "theirs" stage with the path's filters, so a file the pull moved gets its copy at the new path too.
- **Conflict marker length (FR-GIT-07, FR-CHECK-18):** git writes its markers in the length of the file's
  `conflict-marker-size` attribute. `conflictMarkerSizes(paths)` (an optional `Repo` extra; the CLI engine, the
  renderer's `createHostRepo` proxy and the host's `gitConflictMarkerSizes`) gives that length for the paths that have
  the attribute in any form, from one `git check-attr --stdin -z` for the paths not known yet, read like git does
  (`conflictMarkerSize`, checked against the installed git's merges: a whole number from 1 up, sizes below seven too,
  else seven: `set`, `unset`, `0`, `abc`, `12abc`, too large); paths without it are left out, and their markers are
  told from the text by the callers. Answers are kept until the stat of a `.gitattributes` in one of the path's
  folders, `info/attributes`, `config` or `config.worktree` changes (looked at on every call), or `refresh()` (the
  user's own attributes file, which no stat covers). `mergeTree` counts a conflict's regions (`hunks`) as the lines of
  exactly that length (seven without the attribute) with a space or the line's end after them, so a page with shorter
  markers has its conflicts and a criss-cross merge's own conflicts in the common version are not counted again.
- **Stashes:** GitEdit's own stashes carry the tag `GitEdit: <message> [<random>]` and are referenced by commit oid;
  `stashDrop` looks up the current `stash@{n}` right before dropping and verifies the dropped oid (and puts back an
  entry another tool pushed in between, with that stash's own message). Applying first checks that git would do all of
  it, and rejects before touching anything: with a file unmerged anywhere (an overlap not sorted out yet) it is
  `MERGE_CONFLICT` with `details.reason: 'overlap'` and `paths` (git applies nothing then); a file the stash changes
  (as set aside or as staged then) with uncommitted edits in the working tree, or a new file where the stash has one,
  is `DIRTY_WORKTREE` with `paths` (git's merge refuses those only after it reset the index to HEAD and restored the
  stash's new files, a half-applied stash; staged edits of such a file are merged, or conflict, and the stash then goes
  back without its staging, since `--index` would reset the index to HEAD first and refuse that file). When the apply
  conflicts, the user's version of a file git cannot combine is written next to it as `name (mine).ext`
  (`details.copies` of the `MERGE_CONFLICT`), as after a pull's overlap. Then it checks the stash's untracked
  files: if one exists again in the worktree, it rejects `DIRTY_WORKTREE` (`details.paths`) before touching anything
  (git would apply the tracked changes and then fail, leaving a half-applied stash). One exception: a new file git also
  saved as a tracked change with the same content (in HEAD and without an index entry, such as a new page saved under
  the old name of a page renamed in GitEdit), whose HEAD copy the entry's reset wrote back. While that copy is tracked
  and unchanged, the apply runs; its merge writes the new content there, and git's failure to restore that one new file
  ("already exists") counts as applied once the file holds the saved content. In a case-insensitive repository
  (`core.ignorecase`) git saves such a file as a tracked change under HEAD's spelling (FAQ.md for a new page faq.md):
  the apply and the undo of a set-aside that could not finish match the two spellings regardless of letter case, and
  the file gets its own spelling back after the apply. If `checkout` with
  `localChanges: 'stash'` cannot switch and cannot put the changes back either, the error carries `details.stash`
  and says where the changes are. `diffTrees(INDEX, WORKTREE)` reports an unmerged path once (`U`).
- **Submodules:** `status()` marks gitlinks `submodule` with `submoduleChanges` from porcelain v2's `S<c><m><u>`
  (another commit checked out, edits, new files); with another commit it also reads which one (`worktreeOid`,
  `git -C <path> rev-parse HEAD`), since status does not say and `diff-files` shows zeros for it. An untracked folder
  that is a repository of its own (git lists it as `? path/`) is an `untracked` entry marked `nestedRepository`, with
  the slash taken off its path.
- **Deleting branches (FR-GIT-04):** `deleteBranch(name, DeleteBranchOptions)` refuses the current branch
  (`INVALID_ARGUMENT`) and checks before it changes anything. First the commits: git's `branch -d` rule (merged into
  the upstream, else `HEAD`), or with `withUpstream` (the upstream is deleted next) the tip must be on another branch
  or `HEAD`; else `CONFLICT` `details.reason: 'unmerged'` unless `force`. Then the worktree that has the branch checked
  out (looked up only when the git dir has linked worktrees): one whose folder is gone is forgotten (`worktree remove`
  of that folder only, never a repo-wide prune); the main worktree is `BRANCH_IN_WORKTREE` with `details.main`; another
  one is `BRANCH_IN_WORKTREE` unless `removeWorktree` removes it (`git worktree remove`; `CONFLICT` `dirty` without
  `forceWorktree`, `locked`). `signal` stops it. `deleteRemoteBranch('origin/docs/x')` pushes
  the deletion of the full ref (`push --porcelain <remote> :refs/heads/docs/x`, pre-push hook traced like `push`) and
  removes the remote-tracking ref; a branch someone already deleted there ("deleting a non-existent ref", "remote ref
  does not exist") resolves `already-gone` and only drops the stale ref. The remote comes from `remoteOfRef` (names may
  contain `/`). The remote's default branch is refused (`INVALID_ARGUMENT`, `details.reason: 'default-branch'`):
  `<remote>/HEAD`, else the remote's own `HEAD` (`ls-remote --symref`, for remotes added and fetched rather than
  cloned). Refused pushes map like `push` (`PROTECTED_BRANCH`, `REMOTE_REJECTED`). `worktrees()` reads `git worktree
  list --porcelain -z` (`parseWorktreeList`); `branches()` runs it next to for-each-ref, only when there are linked
  worktrees, and marks `worktreeMissing` and `worktreeMain`.
- **Worktrees:** `branches()` reads `%(worktreepath)`, so a local branch checked out in another worktree carries
  `worktreePath` (that worktree's root as git prints it; never set for this worktree's own branch). git refuses to
  check such a branch out or delete it ("is already used by worktree at" since git 2.42, "is already checked out at"
  before); `classifyGitFailure` maps both to `BRANCH_IN_WORKTREE` and `gitFailure` adds `details.branch` and
  `details.worktreePath`. A checkout that stashed local changes first puts them back. `pruneWorktrees()`
  (`git worktree prune`) forgets worktrees whose folders were deleted (locked ones stay), releasing their branches.
  The fingerprint's `worktree` part includes every linked worktree's `HEAD` (and the main worktree's from a linked
  one), so another worktree adding, removing or switching a branch is a `worktree` change.
- **Change detection (FR-GIT-13):** `ingestGitDirEvents` → `classifyGitDirEvents` (new `*.lock` ignored, deleted lock
  = retry signal, `objects/` and `logs/` ignored) → 200 ms trailing / 1 s max debounce → file-system fingerprint (HEAD
  content and target ref stat, index stat, loose ref stats + `packed-refs`/`reftable`, config, state files, locks,
  `FETCH_HEAD`, worktrees) → `RepoChange` only if it changed, with `kinds` from the per-part diff. Own operations
  suppress events and trigger one refresh (`ownOperation: true`) when the write ends. `refresh()` checks on demand
  (window focus, no watcher). A CliRepo that replaces another of the same repository (the host reopens repositories
  when the git program changes) calls `continueChangesFrom(previous)` and then `refresh()`, so a change the previous
  one saw but had not reported yet is not lost; engines share `markers` (`CliGitEngineOptions.markers`) so a merge
  GitEdit started keeps its labels and `startedByGitEdit`.
- **Credentials:** git's helper chain always runs first. Without the bridge, a missing credential fails fast with
  `AUTH_REQUIRED` ("terminal prompts disabled"). With the bridge (`askpassEnv`), `GIT_ASKPASS`/`SSH_ASKPASS` point to
  a POSIX `sh` launcher (Git for Windows runs it through its `sh`) that runs `ASKPASS_CLIENT_SOURCE` with the app's
  Node (`ELECTRON_RUN_AS_NODE=1`); the client sends `{token, prompt}` over the host's named pipe / socket and prints
  the answer. The host's server calls `handleAskpassRequest(line, token, callbacks)`: `onCredentialRequest`,
  `onHostKey` (only an explicit `true` answers "yes"), `onPassphrase`. Rejected credentials → `AUTH_FAILED`.

## Requirements

FR-REPO-01 (open, init), FR-REPO-02 (clone with progress/cancel), FR-REPO-03 (SSH / credential helpers / askpass
part; OAuth deferred), FR-GIT-01 (stage, unstage, discard), FR-GIT-02 (commit, template, sign-off, signing), FR-GIT-03
(fetch, pull, push, ahead/behind), FR-GIT-04 (branches, carry/stash local changes), FR-GIT-05 (protected branch
detection: push rejection → `PROTECTED_BRANCH`), FR-GIT-06 (compare URL only; PR creation deferred), FR-GIT-07
(conflict entries, merge-tree preview, merge start), FR-GIT-08 (history with renames), FR-GIT-09 (read at revision,
`restore`), FR-GIT-10 (blame), FR-GIT-11 to FR-GIT-15, FR-GIT-16 (history of every ref), FR-DIFF-01, FR-DIFF-03, FR-DIFF-12. Design: design-specs/
StatusBar.md, Branch.md, BranchPicker.md, CommitPicker.md, Changes.md, History.md, MergeStart.md, Merge.md.

## Measured (5,000-page fixture, Windows 11, git 2.52.0)

`GITEDIT_PERF=1 pnpm vitest run --project git test/perf.test.ts` (5 runs each): `status` 252–283 ms; `ls-files -s`
(5,252 entries) 60–78 ms; `readBlobs` of 5,035 blobs (6.9 MB) through the long-lived cat-file 86–172 ms;
`ls-tree` of `docs/` 62 ms; `log --follow` of the deploy guide 422 ms. A second run on the same machine under heavy
load (many concurrent builds and test runs): `status` 362–526 ms, `ls-files -s` 98–104 ms, `readBlobs` 155–559 ms,
`ls-tree` 323 ms, `log --follow` 1,980 ms. Treat the first run as the baseline and the second as a loaded worst case.

## TODO

- [x] Types, `Repo`/`GitEngine` contracts, status helpers, GitHub remote parsing and compare URL
- [x] Parsers with fixture outputs; `classifyGitFailure`, `branchNameProblem`
- [x] `createCliGitEngine`: probe (version, capabilities), discover (worktrees, bare), init, clone with progress/cancel, open
- [x] `Repo` methods; change detection logic; lock handling; askpass bridge pieces
- [x] Integration tests against `tools/fixture-repo` and temp repos
- [x] Branches checked out in other worktrees: `worktreePath`, `BRANCH_IN_WORKTREE`, `pruneWorktrees`
- [x] Delete branches on the remote: `deleteRemoteBranch` (FR-GIT-04)
- [x] Delete branches open in other worktrees: `deleteBranch` `removeWorktree` / `forceWorktree` / `withUpstream`, `worktrees`, `worktreeMissing`, `worktreeMain`
- [x] The `conflict-marker-size` attribute: `conflictMarkerSizes` (`git check-attr`, cached), `conflictMarkerSize`, `mergeTree` hunks in that length
- [x] Bundled dugite-native fallback (Q-02, F6): `bundledGit`, `bundledGitLayout`; the desktop app ships it in `resources/git`
- [x] Keep the `StashConflictMarker` records across restarts (B4): `stashConflicts` takes a `StashConflictRecords`
      store, the desktop host's lives in `host-data` (`apps/desktop/src/host/stash-conflicts.ts`).
- [ ] Persist the `OperationMarker`s (today engine memory only). After a restart the app's own merge record
      (`setMergeOwned`) still makes a merge or a pull's rebase GitEdit started count as `startedByGitEdit`, but the merge's
      theirs label comes from `MERGE_MSG` (or the incoming commit's branch) instead of the marker.
- [x] Keep a staged page staged at its new path when the pull moved it (pages, folders, new pages, moves; every pull
      strategy and a stopped pull finished or cancelled)
- [ ] Consent flows for `safe.directory` / `git lfs install --local` (Q-19; errors are typed, the config writes are
      not offered by this package yet). `core.longpaths` needs none: every call sets it (`GIT_STABLE_CONFIG`)
- [ ] LFS: inject bundled git-lfs when `filter=lfs` is used and an installed git has no LFS (only `LFS_MISSING` today; the
      bundled git has its own)
- [x] Sign-in building blocks for every shell (`./hosts`, F56a): the device flow (moved from the desktop's main
      process), the GitHub App's config, token checks and HTTP Basic auth per host (`test/hosts.test.ts`); `./web`'s
      smart HTTP answers `AUTH_REQUIRED` / `AUTH_FAILED` on 401 and 403, and a 404 without a sign-in may be private
- [ ] `createGitHubProvider` (deferred: PR creation)
- [x] Web git parity spike (D-12): `./web` building blocks and parity tests against the CLI engine
      ([report](../../docs/specs/web-git-parity.md))
- [x] Web: sparse clone of the docs root over smart HTTP v2 and the reads of a read-only repository (D-60; tests in
      `test/web-sparse-clone.test.ts`, `test/web-reader.test.ts`, `apps/relay/test/relay.test.ts`)
- [x] Web: writes (`createWebRepoWriter`; tests in `test/web-writer.test.ts` against real git, `apps/web/test/repo-write.test.ts`)
- [x] Web: the local folder mode's known problems checked against git, read-only (D-61; `test/web-local.test.ts`)
- [x] Web: writes in a local folder: attributes and line endings as git has them, staging as `git add` does,
      commits, discards and branch switches in a CRLF checkout, the guard on every write in `.git` (D-61;
      `test/web-local-write.test.ts`)
- [x] Web: branch merges, conflicts, resolve, finish and abort, merge preview, rename-aware merges, stashes, `numstat`
      (F57; `test/web-merge.test.ts` against real git, `apps/web/test/repo-write.test.ts`)
- [ ] Web engine: directory renames and criss-cross merges, `.gitattributes` line endings in status and staging, an
      index refresh that keeps modes, NFD file names, `GitEditError` wrapping

## Tests

`pnpm vitest run --project git` (about 270 tests plus the opt-in perf tests (`perf`, `web-perf`), ~2-4 min on Windows; `test/adversarial.test.ts` holds the review-pass regression tests; spawns real git in temp dirs with an isolated
global config and no system config). `test/helpers/node.ts` holds the Node `ProcessRunner`/`FileSystem` used by the
tests; `test/helpers/http-backend.ts` an in-process smart-HTTP transport (`git http-backend`) for isomorphic-git.
