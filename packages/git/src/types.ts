import type { RelPath } from '@gitedit/platform';

/**
 * Result and value types of the git engine (IMPLEMENTATION 3.7). Paths are {@link RelPath}s relative to the
 * **worktree root** (not the docs root). Dates are ISO 8601 strings with offset (`%aI`). Object ids are full
 * lower-case hex (40 chars for SHA-1, 64 for SHA-256 repositories).
 */

export type Oid = string;

/**
 * Any git revision expression understood by `git rev-parse` (`HEAD`, `main`, `origin/main`, `v1.2`, a full or
 * abbreviated oid, `HEAD~1`, `A...B` where noted). Two special values:
 * - {@link INDEX_REV} (`':'`): the staged content (index stage 0),
 * - {@link WORKTREE_REV}: the working tree; only accepted where documented (diffs). File *content* of the working
 *   tree is read through the FileSystem, never through git.
 * User-provided strings are always passed after `--end-of-options` / validated; they can never become options.
 */
export type Rev = string;
export const INDEX_REV = ':' as const;
export const WORKTREE_REV = '@worktree' as const;

export interface GitCapabilities {
  readonly engine: 'git-cli' | 'web-isogit';
  /** e.g. `"git 2.53.0 (system)"`, `"git 2.53.0 (bundled)"`. */
  readonly version: string;
  readonly objectFormats: readonly ('sha1' | 'sha256')[];
  readonly transports: readonly ('https' | 'ssh' | 'file')[];
  readonly hooks: boolean;
  readonly credentialHelpers: boolean;
  readonly signing: { readonly gpg: boolean; readonly ssh: boolean; readonly x509: boolean; readonly providerVerified: boolean };
  readonly attributes: 'full' | 'eol+lfs';
  readonly lfs: 'git-lfs' | 'builtin' | 'none';
  readonly partialClone: boolean;
  readonly sparseCones: boolean;
  readonly lazyHistory: boolean;
  readonly rebase: 'native' | 'linear-cherry-pick';
  readonly blame: 'local' | 'provider' | 'none';
  readonly renames: 'git' | 'builtin';
  /** Other tools may write to this repository concurrently (desktop: yes). */
  readonly externalWriters: boolean;
  /** Set when git writes are disabled (e.g. unsupported index format on web local-folder mode). */
  readonly readOnlyReason?: string;
}

/** Where a repository lives (from `git rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel`). */
export interface RepoLocation {
  /** Absolute worktree root (host path). */
  readonly root: string;
  /** Absolute per-worktree git dir (`.git`, or `<common>/worktrees/<name>` in a linked worktree). */
  readonly gitDir: string;
  /** Absolute common dir (refs, config, objects). */
  readonly commonDir: string;
  readonly isBare: boolean;
  readonly isLinkedWorktree: boolean;
  readonly objectFormat: 'sha1' | 'sha256';
}

export interface GitInstallation {
  readonly path: string;
  /** Parsed `git --version`, e.g. `2.53.0`. */
  readonly version: string;
  readonly source: 'settings' | 'login-shell-path' | 'well-known' | 'xcode' | 'bundled';
  /** Minimum supported is 2.39 (D-11); older installations are reported with `GIT_TOO_OLD`. */
  readonly supported: boolean;
  /** Settings display string, e.g. `"git 2.52.0 (system)"` (same as `GitCapabilities.version`). */
  readonly display?: string;
  /** Whether the engine has the git that ships with the app (dugite-native, Q-02) to fall back on: `'deferred'` = none (development builds, tests). */
  readonly bundledFallback?: 'available' | 'deferred';
}

export interface HeadState {
  /** `null` on an unborn branch (fresh `git init`). */
  readonly oid: Oid | null;
  /** Short branch name (`docs/deploy-guide`); `null` when detached. */
  readonly branch: string | null;
  readonly detached: boolean;
}

export interface UpstreamState {
  /** e.g. `origin/docs/deploy-guide`. */
  readonly name: string;
  readonly remote: string;
  readonly ahead: number;
  readonly behind: number;
  /** The upstream ref was deleted on the remote (`[gone]`). */
  readonly gone: boolean;
}

export type OperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'am' | 'bisect';

/** An in-progress operation detected from state files (FR-GIT-14). */
export interface OperationState {
  readonly kind: OperationKind;
  /** `MERGE_HEAD` / `CHERRY_PICK_HEAD` / `REVERT_HEAD` target; for a rebase `REBASE_HEAD`, the commit being replayed. */
  readonly incoming?: Oid;
  /** Branch names for the sides (git swaps ours/theirs during a rebase; UI shows these labels). */
  readonly oursLabel: string;
  readonly theirsLabel: string;
  /** For rebase: `onto` and the step counter. */
  readonly onto?: string;
  readonly step?: { readonly current: number; readonly total: number };
  /** For rebase: `orig-head`, the commit the branch was at when the rebase started. */
  readonly origHead?: Oid;
  /** For rebase: the branch being rebased (`main`), while HEAD is detached; absent when it started on a detached HEAD. */
  readonly branch?: string;
  /** `MERGE_MSG` content if present. */
  readonly message?: string;
  /**
   * `true` if GitEdit started this very operation (GitEdit keeps a marker in memory, never in the repo; it is tied to
   * the operation's {@link operationId}, so one another tool started in its place is not GitEdit's).
   */
  readonly startedByGitEdit: boolean;
}

/**
 * Which operation `op` is (FR-GIT-14): the same from one stop of it to the next, another for another operation of the
 * same kind, also one another tool started after aborting the first. A merge is its `MERGE_HEAD`; a rebase its
 * `orig-head` and `onto` (git writes them once when it starts; `REBASE_HEAD` and the step move from commit to commit).
 * Restarting the very same merge or rebase gives the same id: git's state cannot tell those apart.
 */
export function operationId(op: Pick<OperationState, 'kind' | 'incoming' | 'onto' | 'origHead'>): string {
  return op.kind === 'rebase' ? `rebase ${op.origHead ?? ''} ${op.onto ?? ''}` : `${op.kind} ${op.incoming ?? ''}`;
}

/** Cheap summary refreshed on every repo change (status bar, branch menu). */
export interface RepoSnapshot {
  readonly location: RepoLocation;
  readonly head: HeadState;
  /**
   * The current branch's upstream. While a rebase of a branch is stopped (a pull's; HEAD is detached until it ends),
   * that branch's, with the branch's counts: the user is still on it (FR-GIT-14), and it moves only once it is finished.
   */
  readonly upstream: UpstreamState | null;
  readonly operation: OperationState | null;
  /** A `*.lock` file currently exists (another tool is writing). */
  readonly locks: readonly ('index' | 'HEAD' | 'refs' | 'config')[];
  readonly isShallow: boolean;
  /**
   * Time of the last successful fetch (mtime of `FETCH_HEAD`), ms since epoch; before the first fetch of a clone, the
   * time of the clone (mtime of the `refs/remotes/<remote>/HEAD` it wrote).
   */
  readonly lastFetchedAt: number | null;
  /** Opaque fingerprint of HEAD target, index stat, ref stats and state files (IMPLEMENTATION 3.7). */
  readonly fingerprint: string;
}

export type RepoChangeKind = 'head' | 'index' | 'refs' | 'config' | 'operation' | 'fetch' | 'locks' | 'worktree';

/** One raw watcher event inside a git dir (FR-GIT-13). `path` is relative to the git dir or common dir, or absolute. */
export interface GitDirEvent {
  readonly type: 'create' | 'update' | 'delete';
  readonly path: string;
}

/** Emitted only when the fingerprint changed (debounced 200 ms trailing, 1 s max wait). */
export interface RepoChange {
  readonly kinds: readonly RepoChangeKind[];
  readonly snapshot: RepoSnapshot;
  /** `true` if the change came from one of GitEdit's own operations. */
  readonly ownOperation: boolean;
}

/** One side's state in `git status --porcelain=v2` (X = index, Y = worktree). */
export type FileState = 'unmodified' | 'modified' | 'type-changed' | 'added' | 'deleted' | 'renamed' | 'copied' | 'unmerged';

export type ConflictKind = 'both-modified' | 'both-added' | 'both-deleted' | 'added-by-us' | 'added-by-them' | 'deleted-by-us' | 'deleted-by-them';

export interface StatusEntry {
  readonly path: RelPath;
  /** Original path for renames/copies in the index (porcelain v2 type `2`). */
  readonly origPath?: RelPath;
  readonly kind: 'tracked' | 'untracked' | 'ignored' | 'unmerged';
  readonly index: FileState;
  readonly worktree: FileState;
  /** Rename/copy similarity 0-100. */
  readonly score?: number;
  readonly conflict?: ConflictKind;
  readonly headOid?: Oid;
  readonly indexOid?: Oid;
  /** A submodule (a gitlink, mode 160000), whose files are its own repository's. */
  readonly submodule?: boolean;
  /**
   * What changed in a submodule's checkout (porcelain v2 `S<c><m><u>`): another commit checked out than the index's
   * (`worktreeOid`, read from the submodule; absent when it could not be read), edits to its tracked files, new files.
   */
  readonly submoduleChanges?: { readonly commit: boolean; readonly modified: boolean; readonly untracked: boolean; readonly worktreeOid?: Oid };
  /**
   * An untracked folder that is a git repository of its own, not a submodule (porcelain `? path/`): git does not look
   * into it, and adding it would add a link to that repository, not its files.
   */
  readonly nestedRepository?: boolean;
}

export interface Person {
  readonly name: string;
  readonly email: string;
  /** ISO 8601 with offset. */
  readonly date: string;
}

export type ChangeStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';

/** A changed file between two trees (`diff-tree -r -M -z --raw` plus optional `--numstat`). */
export interface FileChange {
  readonly status: ChangeStatus;
  readonly path: RelPath;
  readonly oldPath?: RelPath;
  /** Rename/copy similarity 0-100 (FR-DIFF-12). */
  readonly similarity?: number;
  readonly oldOid?: Oid;
  readonly newOid?: Oid;
  readonly oldMode?: string;
  readonly newMode?: string;
  /** Line counts when requested; `binary` when git reports `-`. */
  readonly additions?: number;
  readonly deletions?: number;
  readonly binary?: boolean;
}

export interface CommitInfo {
  readonly oid: Oid;
  readonly parents: readonly Oid[];
  readonly subject: string;
  readonly body: string;
  readonly author: Person;
  readonly committer: Person;
  /** Only for `log({ follow, paths })`: the path of the followed file in this commit (renames). */
  readonly pathAtCommit?: RelPath;
  /** Only with `nameStatus`. */
  readonly changes?: readonly FileChange[];
}

export interface BranchInfo {
  /** Short name: `docs/deploy-guide`, `origin/release/3.2`. */
  readonly name: string;
  /** `refs/heads/...` or `refs/remotes/...`. */
  readonly ref: string;
  readonly kind: 'local' | 'remote';
  readonly isCurrent: boolean;
  readonly oid: Oid;
  readonly upstream?: UpstreamState;
  /** For remote branches: the remote name. */
  readonly remote?: string;
  /**
   * Local branches checked out in another worktree of this repository (`git worktree`): that worktree's absolute
   * root as git prints it. git refuses to check such a branch out here (`BRANCH_IN_WORKTREE`); open that folder instead.
   */
  readonly worktreePath?: string;
  /**
   * With `worktreePath`: that folder no longer exists (git reports the worktree `prunable`). `deleteBranch` and
   * `pruneWorktrees` forget it, which releases the branch.
   */
  readonly worktreeMissing?: boolean;
  /** With `worktreePath`: that is the repository's main folder (this window is a linked worktree); never removed. */
  readonly worktreeMain?: boolean;
  readonly lastCommit: { readonly date: string; readonly authorName: string; readonly subject: string };
}

/** {@link GitRepo.deleteBranch} options (FR-GIT-04). */
export interface DeleteBranchOptions {
  /** Delete even when its commits are on no other branch (`branch -D`). */
  readonly force?: boolean;
  /**
   * Its upstream is deleted next: being merged into the upstream does not count, its tip must be on another branch
   * (or `HEAD`), else `CONFLICT` `unmerged`.
   */
  readonly withUpstream?: boolean;
  /** Another worktree has it checked out: remove that folder first (`git worktree remove`), after the merge check. */
  readonly removeWorktree?: boolean;
  /** ...even when that folder has uncommitted or untracked files. */
  readonly forceWorktree?: boolean;
  readonly signal?: AbortSignal;
}

/** One entry of `git worktree list --porcelain -z`. */
export interface WorktreeInfo {
  /** Root of the worktree as git prints it. */
  readonly path: string;
  /** `null` for a bare main worktree. */
  readonly head: Oid | null;
  /** Short branch name, `null` when detached (or bare). */
  readonly branch: string | null;
  /** The main worktree (the first entry). */
  readonly isMain: boolean;
  readonly locked: boolean;
  /** Its folder is gone (`prunable`): `git worktree prune` forgets it. */
  readonly missing: boolean;
}

export interface TagInfo {
  readonly name: string;
  readonly oid: Oid;
  /** Commit the tag points to (peeled). */
  readonly target: Oid;
  readonly annotated: boolean;
  readonly date: string;
}

export interface ConflictStage {
  readonly oid: Oid;
  readonly mode: string;
}

/** An unmerged index entry (FR-GIT-07). Labels are branch names, never "ours"/"theirs". */
export interface ConflictEntry {
  readonly path: RelPath;
  readonly kind: ConflictKind;
  readonly base?: ConflictStage;
  readonly ours?: ConflictStage;
  readonly theirs?: ConflictStage;
  readonly oursLabel: string;
  readonly theirsLabel: string;
  /**
   * The labels git wrote after its `<<<<<<<` and `>>>>>>>` lines in the file (ASCII), when known: a conflict GitEdit's
   * own `stash apply` left (set-aside changes put back, a pull's autostash too), which git labels `Updated upstream` and
   * `Stashed changes`, followed by `:<path>` when the page was moved on one side. Marker lines with other labels or none
   * are the file's own text. Absent for every other conflict, also one another tool left with no operation in progress
   * (`merge --squash`, `checkout -m`): its labels are not known, so every marker line counts.
   */
  readonly markerLabels?: { readonly ours: string; readonly theirs: string };
}

export interface RemoteOp {
  /** Default: the upstream's remote, else `origin`. */
  readonly remote?: string;
  readonly signal?: AbortSignal;
  /** Progress lines from git (`--progress`), parsed into phases where possible. */
  readonly onProgress?: (p: { phase: string; percent?: number; message: string }) => void;
}

export interface CommitOptions {
  readonly message: string;
  readonly signoff?: boolean;
  /** `'config'` follows `commit.gpgSign`. */
  readonly sign?: boolean | 'config';
  readonly amend?: boolean;
  /** Commit only these paths (`git commit -- <paths>`); default: the index. */
  readonly only?: readonly RelPath[];
  readonly signal?: AbortSignal;
  /** Hook output lines (pre-commit, commit-msg), streamed. */
  readonly onOutput?: (line: string) => void;
}

export interface CommitResult {
  readonly oid: Oid;
  readonly branch: string | null;
  readonly summary: { readonly files: number; readonly additions: number; readonly deletions: number };
  /** Hooks that ran, with their output. */
  readonly hooks: readonly { readonly name: string; readonly output: string }[];
}

export type LocalChangesPolicy = 'carry' | 'stash' | 'fail';

export interface CheckoutResult {
  readonly branch: string;
  readonly oid: Oid;
  /** Set when local changes were stashed (policy `stash`): the stash commit oid and its tagged message. */
  readonly stash?: { readonly oid: Oid; readonly message: string };
  /** Set when a local tracking branch was created for a remote branch. */
  readonly createdFrom?: string;
}

export interface FetchResult {
  readonly remote: string;
  readonly updatedRefs: readonly { readonly ref: string; readonly from: Oid | null; readonly to: Oid | null }[];
  readonly fetchedAt: number;
}

export interface PullResult {
  readonly strategy: 'merge' | 'rebase' | 'ff-only';
  /**
   * `autostash-conflicts`: the pull itself finished (the branch has the remote's commits), but the uncommitted changes
   * it set aside (`--autostash`) overlap them: git left the files with conflict markers, no operation in progress, and
   * kept the changes in the stash entry {@link PullResult.autostash}.
   */
  readonly outcome: 'up-to-date' | 'fast-forward' | 'merged' | 'rebased' | 'conflicts' | 'autostash-conflicts';
  readonly head: Oid;
  /** Present when `outcome` is `conflicts` (an operation is now in progress) or `autostash-conflicts` (none is). */
  readonly conflicts?: readonly ConflictEntry[];
  /** `autostash-conflicts`: the stash entry git kept the set-aside changes in (`Your changes are safe in the stash`). */
  readonly autostash?: { readonly oid: Oid; readonly message: string };
  /**
   * `autostash-conflicts`: the files both sides changed that git could not combine (an image or another binary file):
   * each keeps the pulled version, and the user's set-aside version was written next to it at `copy`
   * (`diagram (mine).png`).
   */
  readonly copies?: readonly { readonly path: RelPath; readonly copy: RelPath }[];
}

export interface PushResult {
  readonly remote: string;
  readonly ref: string;
  readonly outcome: 'up-to-date' | 'pushed' | 'created' | 'rejected';
  /** For `rejected`: `non-fast-forward`, `protected`, `hook`, ... (mapped to error codes when thrown). */
  readonly reason?: string;
  /** Remote messages (e.g. GitHub's "Create a pull request" URL). */
  readonly remoteMessages: readonly string[];
}

/** {@link GitRepo.deleteRemoteBranch}: the branch is gone from the remote and its remote-tracking ref from this clone. */
export interface DeleteRemoteBranchResult {
  readonly remote: string;
  /** The deleted ref on the remote (`refs/heads/docs/x`). */
  readonly ref: string;
  /** `already-gone`: someone deleted it on the remote before; only the stale remote-tracking ref was removed. */
  readonly outcome: 'deleted' | 'already-gone';
  readonly remoteMessages: readonly string[];
}

/** Dry-run merge (`git merge-tree --write-tree`), used by the MergeStart preview (FR-GIT-07). */
export interface MergeTreeResult {
  readonly clean: boolean;
  readonly treeOid: Oid | null;
  readonly mergeBase: Oid | null;
  /** Files that merge cleanly and change on `ours` when merging `theirs` (relative to ours). Conflicted files are only in `conflicts`. */
  readonly changes: readonly FileChange[];
  /** Conflicted files; `hunks` counts the conflict regions (`<<<<<<<` markers) git wrote for content conflicts. */
  readonly conflicts: readonly { readonly path: RelPath; readonly kind: ConflictKind; readonly hunks?: number }[];
  readonly messages: readonly string[];
  /** Commits reachable from theirs but not ours. */
  readonly incomingCommits: number;
}

export interface MergeStartResult {
  readonly outcome: 'up-to-date' | 'fast-forward' | 'merged' | 'conflicts';
  readonly head: Oid;
  readonly conflicts: readonly ConflictEntry[];
}

export interface StashEntry {
  readonly oid: Oid;
  readonly message: string;
  readonly branch: string | null;
  readonly date: string;
  /** The message starts with GitEdit's stash tag (`GitEdit:`), i.e. GitEdit created it. */
  readonly gitEdit?: boolean;
}

export interface BlameRange {
  readonly oid: Oid;
  /** 1-based, inclusive. */
  readonly startLine: number;
  readonly lineCount: number;
  readonly author: Person;
  readonly summary: string;
  readonly origPath?: RelPath;
}

export interface Page<T> {
  readonly items: readonly T[];
  /** Pass back to get the next page; `null` at the end. */
  readonly cursor: string | null;
}

/** git identity and conventions read from config (FR-GIT-15). */
export interface GitIdentity {
  readonly name: string | null;
  readonly email: string | null;
  /** `commit.template` file content, if configured. */
  readonly commitTemplate: string | null;
  readonly signing: { readonly enabled: boolean; readonly format: 'openpgp' | 'ssh' | 'x509' | null };
  /** `pull.rebase` / `pull.ff` mapped to a strategy, or `null` when unset (Q-18: user config wins). */
  readonly pullStrategy: 'merge' | 'rebase' | 'ff-only' | null;
  /** Hooks present and executable in the effective hooks dir (`core.hooksPath` honoured). */
  readonly hooks: readonly string[];
  /**
   * What the repository asks for that this engine does not do, so commits go ahead without it: git hooks it has, and
   * signing its config turns on (`commit.gpgsign`). Only the web engine in a local folder sets it (D-61); absent: none.
   */
  readonly notRun?: { readonly hooks: boolean; readonly signing: boolean };
}
