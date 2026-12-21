import type { Disposable, RelPath, Task } from '@gitedit/platform';
import type {
  BlameRange,
  BranchInfo,
  CheckoutResult,
  CommitInfo,
  CommitOptions,
  CommitResult,
  ConflictEntry,
  FetchResult,
  FileChange,
  GitCapabilities,
  GitDirEvent,
  GitIdentity,
  GitInstallation,
  LocalChangesPolicy,
  MergeStartResult,
  MergeTreeResult,
  Oid,
  OperationState,
  Page,
  PullResult,
  PushResult,
  DeleteBranchOptions,
  DeleteRemoteBranchResult,
  WorktreeInfo,
  RemoteOp,
  RepoChange,
  RepoLocation,
  RepoSnapshot,
  Rev,
  StashEntry,
  StatusEntry,
  TagInfo,
} from './types';

/**
 * The git engine interfaces. Desktop: the system git CLI driven by `createCliGitEngine`
 * (this package, on a ProcessRunner port, running in the host). Web: `@gitedit/git/web` (isomorphic-git with a sparse
 * layer, `src/web/`) in the web app's repo worker (D-60).
 *
 * Cross-cutting rules for every implementation:
 * - **Only git writes to `.git`** (FR-GIT-11). No private git state; GitEdit markers live in app data.
 * - **Locks (FR-GIT-12):** on "Unable to create '…lock'" retry with backoff 100/250/500/1000/2000 ms, then fail
 *   with `LOCKED` (retryable). Never delete another tool's lock file.
 * - **Concurrency:** one write queue per repository; reads run in parallel with `--no-optional-locks`.
 * - **In-progress operations (FR-GIT-14):** while `operation()` is non-null, `checkout`, `pull`, `merge`,
 *   `stashPush` reject with `OPERATION_IN_PROGRESS`; `conflicts`, `resolve`, `continueOperation`,
 *   `abortOperation` stay available.
 * - **Safety:** `--` before every path, branch names validated with `check-ref-format`, user strings never
 *   become options, `GIT_TERMINAL_PROMPT=0`, stable output flags (`-c color.ui=never -c core.quotePath=false
 *   --no-ext-diff --no-textconv`, `LANGUAGE=C`).
 * - **Cancellation:** every long call accepts a signal; cancel kills the process tree and rejects `CANCELLED`.
 * - **Errors:** `NOT_A_REPOSITORY`, `GIT_NOT_FOUND`, `GIT_TOO_OLD`, `LOCKED`, `OPERATION_IN_PROGRESS`,
 *   `DUBIOUS_OWNERSHIP`, `PATH_TOO_LONG`, `AUTH_REQUIRED`, `AUTH_FAILED`, `SIGNING_FAILED`, `HOOK_FAILED`,
 *   `NOTHING_TO_COMMIT`, `NON_FAST_FORWARD`, `NO_UPSTREAM`, `BRANCH_EXISTS`, `INVALID_REF`, `MERGE_CONFLICT`,
 *   `DIRTY_WORKTREE`, `REMOTE_REJECTED`, `NETWORK`, `LFS_MISSING`, `GIT_FAILED` (fallback, with `details.stderr`
 *   trimmed to 4 KB and `details.exitCode`).
 * - **Performance (measured on 5,000 pages):** `status` 166-300 ms, `diffTrees` with 600 entries incl. 100 renames
 *   147-420 ms, `readBlobs` 5,000 blobs 246-323 ms via one long-lived `cat-file --batch-command --buffer`
 *   (closed after ~10 s idle). Spawning costs ~90 ms on Windows: batch calls.
 */
export interface GitEngine {
  readonly kind: 'git-cli' | 'web-isogit';
  /** Finds the git to use (settings path, login-shell PATH, well-known locations, bundled). */
  probe(): Promise<GitInstallation>;
  /** Locates the repository containing `absPath`, or `null` if it is not inside one. */
  discover(absPath: string): Promise<RepoLocation | null>;
  /** `git init` (FR-REPO-01). `initialBranch` defaults to git's `init.defaultBranch` or `main`. */
  init(absPath: string, o?: { initialBranch?: string }): Promise<RepoLocation>;
  /**
   * `git clone` with progress and cancel (FR-REPO-02). HTTPS and SSH. Credentials come from git's own helper
   * chain, then the GitEdit askpass bridge. On cancel, the partially cloned destination is removed.
   */
  clone(url: string, absDest: string, o?: { branch?: string; depth?: number; signal?: AbortSignal }): Task<RepoLocation>;
  open(location: RepoLocation): Promise<Repo>;
}

export interface LogOptions {
  /** Start revision; default `HEAD`. May be a range (`main..docs/x`). Ignored with {@link LogOptions.allRefs}. */
  rev?: Rev;
  /**
   * Walk every local branch, remote-tracking branch and tag plus `HEAD` (`--branches --remotes --tags HEAD`) instead of
   * `rev`: the git graph (FR-GIT-16). An unborn `HEAD` is left out; a repository without commits yields nothing.
   */
  allRefs?: boolean;
  /**
   * `date`: `--date-order` (children before parents, otherwise newest first; what a graph needs), `topo`:
   * `--topo-order`. Default: git's order (reverse chronological, parents may come before children).
   */
  order?: 'date' | 'topo';
  paths?: readonly RelPath[];
  /**
   * Follow renames of a single path (`--follow`); fills `CommitInfo.pathAtCommit`. From `HEAD`, a path that is the new
   * name of a rename staged in the index (a move not committed yet) is followed from the name it has at `HEAD`.
   */
  follow?: boolean;
  limit?: number;
  /** Opaque cursor from a previous page. */
  cursor?: string;
  /** `--grep` on the message (case-insensitive) — CommitPicker search. */
  grep?: string;
  /** Include `changes` (name-status). */
  nameStatus?: boolean;
  signal?: AbortSignal;
}

export interface Repo {
  readonly location: RepoLocation;
  readonly caps: GitCapabilities;

  // --- state -------------------------------------------------------------------------------------------------
  snapshot(): Promise<RepoSnapshot>;
  /** Fires on external and own changes to HEAD, index, refs, config and state files (FR-GIT-13). */
  onDidChange(cb: (e: RepoChange) => void): Disposable;
  operation(): Promise<OperationState | null>;
  identity(): Promise<GitIdentity>;
  /** `git config --get`, resolved with the full config cascade. */
  config(key: string): Promise<string | null>;

  // --- working tree / index ----------------------------------------------------------------------------------
  /** `status --porcelain=v2 -z --branch --untracked-files=all` (optionally limited to pathspecs). */
  status(o?: { pathspec?: readonly RelPath[]; signal?: AbortSignal }): Promise<StatusEntry[]>;
  stage(paths: readonly RelPath[]): Promise<void>;
  unstage(paths: readonly RelPath[]): Promise<void>;
  /** Restores worktree files from the index (`restore --worktree`), and removes untracked ones. Destructive: the UI confirms first. */
  discard(paths: readonly RelPath[]): Promise<void>;
  /** `git mv` semantics including case-only renames (via an intermediate name on case-insensitive volumes). */
  move(from: RelPath, to: RelPath): Promise<void>;
  /** Updates index entries for moves the applier already did on disk (keeps OIDs, so status shows a 100% rename). */
  recordMoves(moves: readonly { from: RelPath; to: RelPath }[]): Promise<void>;
  indexEntries(prefix?: RelPath): AsyncIterable<{ path: RelPath; oid: Oid; mode: string; stage: 0 | 1 | 2 | 3 }>;

  // --- objects ----------------------------------------------------------------------------------------------
  /** Resolves a revision to a commit oid (`INVALID_REF` if unknown). */
  resolve(rev: Rev): Promise<Oid>;
  /**
   * Blob at `rev:path`, in repository form. `INDEX_REV` reads the staged blob. `NOT_FOUND` if the path does not exist
   * there. `filters: true`: the bytes as a checkout writes them (line endings, smudge filters; NFR-10).
   */
  readBlob(rev: Rev, path: RelPath, o?: { filters?: boolean }): Promise<{ oid: Oid; bytes: Uint8Array }>;
  /** Batch blob reads by oid (cacheable forever). Missing oids are skipped. */
  readBlobs(oids: readonly Oid[], o?: { signal?: AbortSignal }): AsyncIterable<[Oid, Uint8Array]>;
  /** `ls-tree -r -z` below `prefix` at `rev`. */
  listTree(rev: Rev, prefix?: RelPath): AsyncIterable<{ path: RelPath; oid: Oid; mode: string }>;

  // --- history and diff -------------------------------------------------------------------------------------
  log(o: LogOptions): AsyncIterable<CommitInfo>;
  /** Changed files between two trees; `b` may be `WORKTREE_REV` or `INDEX_REV`. Renames detected by default (FR-DIFF-12). */
  diffTrees(a: Rev, b: Rev, o?: { pathspec?: readonly RelPath[]; renames?: boolean; numstat?: boolean; signal?: AbortSignal }): Promise<FileChange[]>;
  mergeBase(a: Rev, b: Rev): Promise<Oid | null>;
  /** Number of commits in `from..to` (ahead/behind of arbitrary pairs). */
  countCommits(from: Rev, to: Rev): Promise<number>;
  blame?(rev: Rev, path: RelPath): Promise<BlameRange[]>;

  // --- commits ----------------------------------------------------------------------------------------------
  /** Runs hooks, honours signing config. `NOTHING_TO_COMMIT`, `HOOK_FAILED` (details.hook, details.output), `SIGNING_FAILED`. */
  commit(o: CommitOptions): Promise<CommitResult>;

  // --- branches and tags ------------------------------------------------------------------------------------
  branches(o?: { includeRemote?: boolean }): Promise<BranchInfo[]>;
  tags(): Promise<TagInfo[]>;
  /** `BRANCH_EXISTS`, `INVALID_REF`. */
  createBranch(name: string, start?: Rev): Promise<void>;
  /**
   * Refuses to delete the current branch (`INVALID_ARGUMENT`). Checks first, then changes things: `CONFLICT`
   * `details.reason: 'unmerged'` unless `force` (with `withUpstream` the upstream does not count as a merge); a
   * branch another worktree has checked out is `BRANCH_IN_WORKTREE` (`details.main` for the main folder) unless
   * `removeWorktree` removes that folder (`CONFLICT` `dirty` without `forceWorktree`, `locked`); a worktree whose
   * folder is gone is forgotten (that one only).
   */
  deleteBranch(name: string, o?: DeleteBranchOptions): Promise<void>;
  /**
   * Switches branches (FR-GIT-04). A remote branch `origin/x` creates and checks out a local tracking branch `x`.
   * `localChanges`: `carry` = keep working-tree changes (fails with `DIRTY_WORKTREE` if git cannot carry them),
   * `stash` = stash with a tagged message first (referenced by oid, never `stash@{n}`), `fail` = refuse if dirty.
   */
  checkout(target: string, o: { localChanges: LocalChangesPolicy; signal?: AbortSignal }): Promise<CheckoutResult>;

  // --- remotes ----------------------------------------------------------------------------------------------
  remotes(): Promise<{ name: string; fetchUrl: string; pushUrl: string }[]>;
  fetch(o?: RemoteOp & { prune?: boolean }): Promise<FetchResult>;
  /**
   * Pulls with the user's `pull.rebase` / `pull.ff` (Q-18), `strategy` when they set none. `override`: `strategy` for
   * this one pull over their settings, which the user chose (pull.ff=only on a branch that diverged:
   * `NON_FAST_FORWARD` with `details.reason: 'ff-only'`).
   */
  pull(o: RemoteOp & { strategy: 'merge' | 'rebase' | 'ff-only'; override?: boolean }): Promise<PullResult>;
  /**
   * Pushes the current (or the given) branch. `forceWithLease` adds `--force-with-lease --force-if-includes`: the push may
   * overwrite the remote branch only if its tip is the one last fetched **and** was integrated into the local branch
   * (reflog), so a background fetch never turns a force push into silent data loss (`NON_FAST_FORWARD` otherwise).
   */
  push(o: RemoteOp & { setUpstream?: boolean; forceWithLease?: boolean; branch?: string }): Promise<PushResult>;
  /**
   * Deletes a branch on its remote (FR-GIT-04): `ref` is the remote-tracking name (`origin/docs/x`); pushes the
   * deletion (`push <remote> :refs/heads/docs/x`, pre-push hook included) and removes the remote-tracking ref. A branch
   * someone already deleted there resolves `already-gone`. `INVALID_REF` (no such remote branch), `INVALID_ARGUMENT`
   * (the remote's default branch, `<remote>/HEAD`), `PROTECTED_BRANCH`, `REMOTE_REJECTED`, `HOOK_FAILED`, `AUTH_*`.
   */
  deleteRemoteBranch(ref: string, o?: Omit<RemoteOp, 'remote'>): Promise<DeleteRemoteBranchResult>;

  // --- stash (GitEdit's own, by oid) ---------------------------------------------------------------------------
  /** Stashes worktree + index (+ untracked) with `message` prefixed by the GitEdit tag. `null` if nothing to stash. */
  stashPush(message: string, o?: { includeUntracked?: boolean }): Promise<StashEntry | null>;
  /** Applies (and on success drops) the stash with this oid. Conflicts leave the stash in place and reject `MERGE_CONFLICT`. */
  stashPop(oid: Oid): Promise<void>;
  stashes(): Promise<StashEntry[]>;

  // --- merge and conflicts ----------------------------------------------------------------------------------
  /** Dry run (`merge-tree --write-tree --name-only --messages`); writes no refs and touches no files. */
  mergeTree(ours: Rev, theirs: Rev): Promise<MergeTreeResult>;
  /** Starts `git merge --no-ff --no-commit theirs` (so the resolver can finish it). */
  merge(theirs: Rev, o?: { message?: string; signal?: AbortSignal }): Promise<MergeStartResult>;
  /** Index stages 1/2/3 with oids and branch labels. */
  conflicts(): Promise<ConflictEntry[]>;
  /** Writes the resolution and stages it (`content` bytes are written to the worktree first). */
  resolve(path: RelPath, r: { content: Uint8Array } | { take: 'base' | 'ours' | 'theirs' } | { delete: true }): Promise<void>;
  /**
   * `merge --continue` / `rebase --continue` / ... (commits with `message` when given). The commit, or `null` when the
   * operation went on and stopped again (a rebase's next commit). A continue git refused without moving rejects (a
   * rebase with unstaged changes to tracked files, submodules not counted as in git: `DIRTY_WORKTREE` with
   * `details.paths`; FR-GIT-14).
   */
  continueOperation(o?: { message?: string; signal?: AbortSignal; onOutput?: (line: string) => void }): Promise<CommitResult | null>;
  abortOperation(): Promise<void>;

  /** Stops long-lived child processes and watchers. */
  dispose(): void;

  // --- optional extras (implemented by the desktop CLI engine) ----------------------------------------------------
  /** Restores files from `source` with git's filters applied (`restore --source`; FR-GIT-09 "restore"). */
  restore?(paths: readonly RelPath[], o: { source: Rev; staged?: boolean }): Promise<void>;
  /**
   * Applies a stash by oid without dropping it (`MERGE_CONFLICT` keeps it, with `details.copies`: the user's version of a
   * file git cannot combine, written next to it). Refused before anything is touched: `MERGE_CONFLICT` (`details.reason:
   * 'overlap'`, `paths`) while a file is unmerged, `DIRTY_WORKTREE` (`paths`) when files it changes have uncommitted
   * edits it would overwrite, or a new file it set aside exists again.
   */
  stashApply?(oid: Oid): Promise<void>;
  /** Drops a stash by oid (its `stash@{n}` is looked up and verified at drop time). */
  stashDrop?(oid: Oid): Promise<void>;
  /** Fetch URL of a remote with `insteadOf` applied (`ls-remote --get-url`), for provider detection. */
  remoteUrl?(remote?: string): Promise<string | null>;
  /** One page of history with a cursor (host RPC). */
  logPage?(o: LogOptions & { limit: number }): Promise<Page<CommitInfo>>;
  /** Feeds git-dir watcher events from the host's watcher (FR-GIT-13). */
  ingestGitDirEvents?(events: readonly GitDirEvent[]): void;
  /** Recomputes the fingerprint now and emits/returns a change if it differs (no watcher, window focus). */
  refresh?(): Promise<RepoChange | null>;
  /**
   * Forgets the worktrees whose folders are gone (`git worktree prune`; locked ones are kept), so their branches can be
   * checked out again.
   */
  pruneWorktrees?(): Promise<void>;
  /** The main worktree and the linked ones (`git worktree list`). */
  worktrees?(): Promise<WorktreeInfo[]>;
  /**
   * The length of the conflict markers git's merges write into each of `paths` (their `conflict-marker-size`
   * attribute, as git reads it: `conflictMarkerSize`), for the paths that have the attribute in any form; the others
   * are left out (git writes seven there, and what is in them is told from the text). One `git check-attr --stdin`
   * for the paths not known yet; answers are kept until a `.gitattributes` in a folder of the path, `info/attributes`
   * or the repository's config changes, or {@link Repo.refresh} runs (FR-GIT-07, FR-CHECK-18).
   */
  conflictMarkerSizes?(paths: readonly RelPath[], o?: { signal?: AbortSignal }): Promise<Map<RelPath, number>>;
}
