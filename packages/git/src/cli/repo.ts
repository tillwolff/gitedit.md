import {
  Emitter,
  GitEditError,
  isGitEditError,
  throwIfAborted,
  toDisposable,
  type Disposable,
  type FileStat,
  type FileSystem,
  type RelPath,
  type Watcher,
} from '@gitedit/platform';
import type { LogOptions, Repo } from '../repo';
import {
  INDEX_REV,
  WORKTREE_REV,
  operationId,
  type BlameRange,
  type BranchInfo,
  type CheckoutResult,
  type CommitInfo,
  type CommitOptions,
  type CommitResult,
  type ConflictEntry,
  type ConflictStage,
  type FetchResult,
  type FileChange,
  type GitDirEvent,
  type GitCapabilities,
  type GitIdentity,
  type LocalChangesPolicy,
  type MergeStartResult,
  type MergeTreeResult,
  type Oid,
  type OperationKind,
  type OperationState,
  type Page,
  type PullResult,
  type PushResult,
  type DeleteBranchOptions,
  type DeleteRemoteBranchResult,
  type RemoteOp,
  type RepoChange,
  type RepoChangeKind,
  type RepoLocation,
  type RepoSnapshot,
  type Rev,
  type StashEntry,
  type StatusEntry,
  type TagInfo,
  type WorktreeInfo,
} from '../types';
import { CatFileReader } from './catfile';
import { RepoChangeTracker, fingerprintString, toGitDirPath, type FingerprintParts } from './changes';
import type { GitFeatures } from './discovery';
import { gitFailure } from './errors';
import { GitExecutor, type GitExecOptions, type GitExecResult } from './exec';
import {
  DEFAULT_CONFLICT_MARKER_SIZE,
  FOR_EACH_REF_FORMAT,
  GITEDIT_STASH_TAG,
  LogRecordSplitter,
  LOG_FORMAT,
  STASH_FORMAT,
  TAG_FORMAT,
  conflictKindFromStages,
  conflictMarkerSize,
  diffRefSnapshots,
  parseBlamePorcelain,
  parseCheckAttr,
  parseFetchPorcelain,
  parseForEachRef,
  parseLogRecord,
  parseLsFilesStage,
  parseLsTree,
  parseMergeTree,
  parseProgressLine,
  parsePushPorcelain,
  parseRawDiff,
  parseRemoteVerbose,
  parseStashList,
  parseStatusV2,
  parseTags,
  parseTrack,
  parseWorktreeList,
  remoteOfRef,
  shortRefName,
  type IndexEntry,
  type PushRefStatus,
} from './parsers';
import { branchNameProblem } from './refname';
import {
  SerialQueue,
  assertSafePath,
  assertSafePaths,
  assertSafeRev,
  chunkArgs,
  isOid,
  literalPathspec,
  nfc,
  pathVariants,
  pathspecStdin,
  randomTag,
  sleep,
  splitHost,
  splitLines,
  splitNul,
  utf8,
  variantPathspecs,
} from './util';

/** Marker for operations GitEdit started (kept in memory, never in the repository; FR-GIT-11). */
export interface OperationMarker {
  readonly kind: OperationKind;
  /**
   * The {@link operationId} of the operation it marks. The markers live as long as the host, also while no window has
   * the repository open: an operation in progress with another id is not the one GitEdit started (FR-GIT-14).
   */
  readonly id: string;
  readonly oursLabel: string;
  readonly theirsLabel: string;
}

/**
 * The conflicts GitEdit's own `stash apply` left (a pull's set-aside changes, FR-GIT-03; set-aside work put back,
 * FR-GIT-04), whose markers git labels {@link STASH_MARKER_LABELS}; kept in {@link StashConflictRecords} (in memory,
 * or by the desktop host in its data folder, B4). An entry counts only while the file has the stages recorded
 * (`conflictKey`, the path and both sides' blobs), so a later conflict at the same path that another tool left (`merge
 * --squash`, `checkout -m`) is not taken for it. (`checkout -m` on a file of that same conflict writes markers with
 * other labels over the same blobs: those are taken for the page's text, also before the host kept the records.)
 */
export interface StashConflictMarker {
  readonly entries: ReadonlySet<string>;
}

/**
 * Where the {@link StashConflictMarker}s are kept, keyed by git dir: a `Map` (in memory), or a store that keeps them
 * across restarts (the desktop host's, in the app's data folder: B4, FR-GIT-07), so the markers of a pull's set-aside
 * changes keep their labels after the app or its host restarts. {@link CliRepo} gets, sets and deletes whole records only.
 */
export interface StashConflictRecords {
  get(gitDir: string): StashConflictMarker | undefined;
  set(gitDir: string, marker: StashConflictMarker): unknown;
  delete(gitDir: string): unknown;
}

/** A file in a tree: its mode and blob. */
interface TreeBlob {
  readonly mode: string;
  readonly oid: string;
}

/** A `diff-tree -r` record in git's spelling of the paths; `a` / `b` absent on the side without the file. */
interface TreeChange {
  readonly status: string;
  readonly path: string;
  /** Renames and copies: the path on side `a`. */
  readonly from?: string;
  readonly a: TreeBlob | undefined;
  readonly b: TreeBlob | undefined;
}

/** The labels `stash apply` gives its markers (not translated). */
const STASH_MARKER_LABELS = { ours: 'Updated upstream', theirs: 'Stashed changes' } as const;
/** The message git stores the changes a merge or rebase set aside with when they do not go back cleanly (not translated). */
const AUTOSTASH_MESSAGE = 'autostash';
/** `details.reason` of a `stash apply` whose changes are back in the files but not recorded in the index (B13). */
const STAGING_NOT_RECORDED = 'staging-not-recorded';

/** Bytes as a string of one char (U+0000 to U+00FF) per byte, so names that are not UTF-8 survive a round trip. */
function toByteString(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return s;
}

/** The bytes of a {@link toByteString} string. */
function fromByteString(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
const conflictKey = (c: Pick<ConflictEntry, 'path' | 'ours' | 'theirs'>): string => `${nfc(c.path)}\0${c.ours?.oid ?? ''}\0${c.theirs?.oid ?? ''}`;

/**
 * What git prints when `index.lock` is held at the moment it refreshes the index at its start, before it has changed
 * anything (git 2.49 on Windows prints nothing else then): `stash push` "error: could not write index", `merge`
 * (try_merge_strategy) "fatal: Unable to write index.". The lock is usually another tool's `git status` (it holds
 * `index.lock` while it looks at the working tree) and gone before GitEdit can look, so these run again
 * ({@link GitExecOptions.briefLock}; FR-GIT-12). (`stash apply` runs on a copy of the index, see `#onIndexCopy`.) Older
 * gits (git >= 2.40 is supported) say less: see {@link stashIndexRefreshFailed} and `LEGACY_MERGE_INDEX_REFRESH_FAILED`.
 */
const STASH_INDEX_REFRESH_FAILED = /^error: could not write index\r?$/m;
const MERGE_INDEX_REFRESH_FAILED = /^(?:fatal|error): Unable to write index\.\r?$/m;
/**
 * Before git 2.46 `merge` printed "error: Unable to write index." for that refresh and went on as if the merge had
 * conflicts: it wrote MERGE_HEAD with nothing merged, so `merge` forgets that merge before it runs again (FR-GIT-12).
 * (With `--no-commit` the refresh at the start of the merge strategy is the only place that prints it.)
 */
const LEGACY_MERGE_INDEX_REFRESH_FAILED = /^error: Unable to write index\.\r?$/m;

/**
 * Whether `stash push` failed in the index refresh it starts with: "error: could not write index", or,
 * before git 2.44, exit code 1 with nothing printed at all (git 2.43 says nothing else when `index.lock` is held then).
 */
function stashIndexRefreshFailed(r: GitExecResult): boolean {
  return STASH_INDEX_REFRESH_FAILED.test(r.stderr) || (r.exitCode === 1 && r.stderr.trim() === '' && r.stdout.length === 0);
}

export interface CliRepoDeps {
  readonly exec: GitExecutor;
  readonly location: RepoLocation;
  readonly caps: GitCapabilities;
  readonly features: GitFeatures;
  /** File systems rooted at the per-worktree git dir, the common dir and the worktree root. */
  readonly gitFs: FileSystem;
  readonly commonFs: FileSystem;
  readonly worktreeFs: FileSystem;
  readonly openFileSystem: (absRoot: string) => Promise<FileSystem>;
  readonly watcher?: Watcher;
  readonly markers: Map<string, OperationMarker>;
  /** The conflicts GitEdit's `stash apply` left, keyed by git dir (shared like `markers`). */
  readonly stashConflicts: StashConflictRecords;
  readonly catFileIdleMs?: number;
  readonly onDispose?: () => void;
}

const HOOK_NAMES = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'post-rewrite',
  'reference-transaction',
  'push-to-checkout',
  'pre-auto-gc',
  'fsmonitor-watchman',
  'post-index-change',
];

const STATE_FILES = [
  'HEAD',
  'index',
  'ORIG_HEAD',
  'FETCH_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'rebase-merge/msgnum',
  'rebase-apply/next',
  'index.lock',
  'HEAD.lock',
  'config.worktree',
  'info/sparse-checkout',
] as const;
const COMMON_FILES = [
  'packed-refs',
  'config',
  'FETCH_HEAD',
  'config.lock',
  'packed-refs.lock',
  'reftable/tables.list',
  'shallow',
  'worktrees',
  'info/sparse-checkout',
] as const;
const OPERATION_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer'] as const;

const statKey = (s: FileStat | null | undefined): string => (s ? `${s.kind}:${s.mtimeMs}:${s.size}:${s.ino ?? ''}` : '-');

/**
 * What {@link CliRepo.conflictMarkerSizes} knows (FR-GIT-07, FR-CHECK-18): git's answers per path and the attribute
 * files they were read from, as stat keys. git reads a path's attributes from the `.gitattributes` of each of its
 * folders (macros only from the top one), `info/attributes` and the files `core.attributesFile` and the system name;
 * the repository's config can point at another file (or at a tree, `attr.tree`).
 */
interface AttributeCache {
  /** `info/attributes`, `config` (common dir) and `config.worktree`. */
  readonly sources: string;
  /** The `.gitattributes` of each folder ('' = the top) a cached path is in. */
  readonly folders: Map<string, string>;
  /** git's marker length per path; `null`: no attribute. */
  readonly sizes: Map<RelPath, number | null>;
}

/** The folders whose `.gitattributes` git reads for `paths`: each path's folder and those above it, the top one (`''`) first. */
function attributeFolders(paths: readonly RelPath[]): string[] {
  const out = new Set<string>(['']);
  for (const p of paths) {
    // Every folder above one already listed is listed too.
    for (let d = p.slice(0, Math.max(0, p.lastIndexOf('/'))); d !== '' && !out.has(d); d = d.slice(0, Math.max(0, d.lastIndexOf('/')))) out.add(d);
  }
  return [...out];
}

/**
 * A new file a stash entry saved that its working-tree commit holds too (FR-GIT-04): `path` is its spelling in the entry's
 * third parent, `as` the one in the working-tree commit, HEAD and the index (another letter case on a case-insensitive
 * volume: faq.md as FAQ.md).
 */
interface SavedTwice {
  path: string;
  as: string;
}

interface FingerprintResult {
  parts: FingerprintParts;
  locks: RepoSnapshot['locks'];
  headText: string | null;
  isShallow: boolean;
  lastFetchedAt: number | null;
}

/**
 * {@link Repo} on the system git CLI (IMPLEMENTATION 3.7). Writes go through one queue per repository; reads run in
 * parallel without optional locks. See {@link Repo} for the cross-cutting rules.
 */
export class CliRepo implements Repo {
  readonly location: RepoLocation;
  readonly caps: GitCapabilities;
  readonly #d: CliRepoDeps;
  readonly #exec: GitExecutor;
  readonly #queue = new SerialQueue();
  readonly #network = new SerialQueue();
  readonly #cat: CatFileReader;
  readonly #changes = new Emitter<RepoChange>();
  readonly #lockWaiters = new Set<() => void>();
  #lockReleases = 0;
  #tracker: RepoChangeTracker | null = null;
  #watch: Promise<Disposable> | null = null;
  #disposed = false;
  #emptyTree: Promise<string> | null = null;
  #attributes: AttributeCache | null = null;

  constructor(d: CliRepoDeps) {
    this.#d = d;
    this.location = d.location;
    this.caps = d.caps;
    this.#exec = d.exec;
    this.#cat = new CatFileReader(
      () => this.#exec.spawn(['cat-file', '--batch-command', '--buffer'], { cwd: this.location.root }),
      d.catFileIdleMs !== undefined ? { idleMs: d.catFileIdleMs } : {},
    );
  }

  /** How many times a lock file disappeared (fed by {@link ingestGitDirEvents}); a retry checks it before waiting. */
  get lockReleases(): number {
    return this.#lockReleases;
  }

  /** Resolves when a lock file disappears (fed by {@link ingestGitDirEvents}); used to retry early. */
  lockReleased = (): Promise<void> =>
    new Promise<void>((resolve) => {
      this.#lockWaiters.add(resolve);
    });

  // --- plumbing ------------------------------------------------------------------------------------------------------

  #git(args: readonly string[], o: Omit<GitExecOptions, 'cwd'> = {}): Promise<GitExecResult> {
    if (this.#disposed) return Promise.reject(new GitEditError('CANCELLED', 'The repository was closed.'));
    return this.#exec.run(args, { cwd: this.location.root, lockHeld: this.#indexLockHeld, ...o });
  }

  async #text(args: readonly string[], o: Omit<GitExecOptions, 'cwd'> = {}): Promise<string> {
    return utf8((await this.#git(args, o)).stdout);
  }

  #raw(args: readonly string[], o: Omit<GitExecOptions, 'cwd'> = {}): Promise<GitExecResult> {
    return this.#exec.raw(args, { cwd: this.location.root, lockHeld: this.#indexLockHeld, ...o });
  }

  /**
   * Some commands report a held `index.lock` without git's usual "Unable to create '…lock': File exists" (git 2.49 on
   * Windows: `stash push` prints only "could not write index", `merge` "Unable to write index."; FR-GIT-12). Those
   * messages also mean a full disk or missing permissions, so they count as a lock only while `<gitdir>/index.lock`
   * exists. A lock already released when git exits is the `briefLock` case (see `STASH_INDEX_REFRESH_FAILED`).
   */
  #indexLockHeld = async (r: GitExecResult): Promise<boolean> =>
    /could not write index|Unable to write (?:new )?index/i.test(r.stderr) && (await this.#indexLockExists());

  /** {@link #indexLockHeld} for `stash push`, which before git 2.44 prints nothing then ({@link stashIndexRefreshFailed}). */
  #stashIndexLockHeld = async (r: GitExecResult): Promise<boolean> =>
    (await this.#indexLockHeld(r)) || (stashIndexRefreshFailed(r) && (await this.#indexLockExists()));

  async #indexLockExists(): Promise<boolean> {
    return (await this.#d.gitFs.stat('index.lock').catch(() => null)) !== null;
  }

  /** Runs `fn` in the write queue and marks it as GitEdit's own operation for change detection. */
  #write<T>(fn: () => Promise<T>): Promise<T> {
    return this.#queue.run(async () => {
      const end = this.#tracker?.beginOwnOperation();
      try {
        return await fn();
      } finally {
        end?.();
      }
    });
  }

  #networkOp<T>(fn: () => Promise<T>): Promise<T> {
    return this.#network.run(async () => {
      const end = this.#tracker?.beginOwnOperation();
      try {
        return await fn();
      } finally {
        end?.();
      }
    });
  }

  /**
   * git's own spelling of each path (RelPaths are NFC; git may store NFD names, e.g. commits made on macOS). Paths
   * without normalization variants are returned unchanged without spawning git. Looks in the index and working tree
   * (`ls-files -c -o`), then in the tree of `rev` (default `HEAD`); `tree: true` looks only in `rev`'s tree. Mixed
   * spellings (an NFD folder with an NFC file name) are found by listing below the deepest unambiguous folder.
   * Unknown paths come back as given, so git reports them as usual.
   */
  async #spell(paths: readonly RelPath[], o: { rev?: Rev; tree?: boolean } = {}): Promise<string[]> {
    const out = [...paths];
    const todo = new Map<string, number[]>();
    paths.forEach((p, i) => {
      if (pathVariants(p).length > 1) {
        const key = p.normalize('NFC');
        todo.set(key, [...(todo.get(key) ?? []), i]);
      }
    });
    if (todo.size === 0) return out;
    const found = new Map<string, string>();
    const take = (raw: string) => {
      const segs = raw.replace(/\/$/, '').split('/');
      for (const key of todo.keys()) {
        if (found.has(key)) continue;
        const k = key.split('/').length;
        if (segs.length < k) continue;
        const cand = segs.slice(0, k).join('/');
        if (cand.normalize('NFC') === key) found.set(key, cand);
      }
    };
    const missing = () => [...todo.keys()].filter((k) => !found.has(k));
    const rev = o.rev ?? 'HEAD';
    const listWorktree = async (specs: string[]) => {
      for (const g of chunkArgs(specs)) {
        const r = await this.#raw(['ls-files', '-z', '-c', '-o', '--exclude-standard', '--', ...g]);
        if (r.exitCode === 0) for (const p of splitNul(utf8(r.stdout))) take(p);
      }
    };
    const listTree = async (specs: string[]) => {
      if (rev === 'HEAD' && (await this.#headOid()) === null) return;
      for (const g of chunkArgs(specs)) {
        const r = await this.#raw(['ls-tree', '-r', '-z', '--name-only', '--full-tree', '--end-of-options', rev, '--', ...g]);
        if (r.exitCode === 0) for (const p of splitNul(utf8(r.stdout))) take(p);
      }
    };
    const specs = (keys: string[]) => variantPathspecs(keys);
    if (!o.tree) await listWorktree(specs(missing()));
    if (missing().length > 0) await listTree(specs(missing()));
    if (missing().length > 0) {
      // Mixed spellings: list below the deepest folder whose name has no variants.
      const bases = new Set(
        missing().map((k) => {
          const segs = k.split('/');
          const i = segs.findIndex((s) => pathVariants(s).length > 1);
          return segs.slice(0, Math.max(0, i)).join('/');
        }),
      );
      const baseSpecs = [...bases].map((b) => (b === '' ? ':(top)' : literalPathspec(b)));
      if (!o.tree) await listWorktree(baseSpecs);
      if (missing().length > 0) await listTree(baseSpecs);
    }
    for (const [key, idx] of todo) {
      const raw = found.get(key);
      if (raw !== undefined) for (const i of idx) out[i] = raw;
    }
    return out;
  }

  async #assertNoOperation(action: string): Promise<void> {
    const op = await this.operation();
    if (op) {
      throw new GitEditError('OPERATION_IN_PROGRESS', `A ${op.kind} is in progress. Finish or abort it before you ${action}.`, {
        details: { kind: op.kind, action },
      });
    }
  }

  // --- state ---------------------------------------------------------------------------------------------------------

  async #readState(fs: FileSystem, p: string): Promise<string | null> {
    try {
      return utf8(await fs.readFile(p));
    } catch (e) {
      if (isGitEditError(e, 'NOT_FOUND')) return null;
      throw e;
    }
  }

  async #walkRefs(): Promise<{ path: string; stat: FileStat | null }[]> {
    const paths: string[] = [];
    try {
      for await (const p of this.#d.commonFs.walk('refs')) paths.push(p);
    } catch (e) {
      if (!isGitEditError(e, 'NOT_FOUND')) throw e;
    }
    paths.sort();
    const stats = paths.length > 0 ? await this.#d.commonFs.statMany(paths) : [];
    return paths.map((path, i) => ({ path, stat: stats[i] ?? null }));
  }

  async #fingerprint(): Promise<FingerprintResult> {
    const g = this.#d.gitFs;
    const c = this.#d.commonFs;
    const [gs, cs, headText, refs, worktrees] = await Promise.all([
      g.statMany([...STATE_FILES]),
      c.statMany([...COMMON_FILES]),
      this.#readState(g, 'HEAD'),
      this.#walkRefs(),
      c.readDir('worktrees').catch(() => []),
    ]);
    const gsm = new Map<string, FileStat | null>(STATE_FILES.map((f, i) => [f, gs[i] ?? null]));
    const csm = new Map<string, FileStat | null>(COMMON_FILES.map((f, i) => [f, cs[i] ?? null]));
    // What the other worktrees have checked out (their branches cannot be checked out here): every linked worktree's
    // HEAD, and the main worktree's when this one is linked.
    const headPaths = [...(this.location.gitDir === this.location.commonDir ? [] : ['HEAD']), ...worktrees.map((w) => `worktrees/${w.name}/HEAD`)];
    const otherHeads = headPaths.length > 0 ? await c.statMany(headPaths) : [];
    const head = (headText ?? '').trim();
    const target = head.startsWith('ref: ') ? head.slice(5) : null;
    const targetStat = target ? refs.find((r) => r.path === target)?.stat : null;
    const refLocks = refs.filter((r) => r.path.endsWith('.lock'));
    const locks: ('index' | 'HEAD' | 'refs' | 'config')[] = [];
    if (gsm.get('index.lock')) locks.push('index');
    if (gsm.get('HEAD.lock')) locks.push('HEAD');
    if (csm.get('packed-refs.lock') || refLocks.length > 0) locks.push('refs');
    if (csm.get('config.lock')) locks.push('config');
    const fetchStats = [gsm.get('FETCH_HEAD'), this.location.gitDir === this.location.commonDir ? null : csm.get('FETCH_HEAD')];
    let fetchTimes = fetchStats.filter((s): s is FileStat => !!s).map((s) => s.mtimeMs);
    // git clone writes no FETCH_HEAD, but `refs/remotes/<remote>/HEAD`: until the first fetch (which writes FETCH_HEAD),
    // the clone is the last time the remote was read.
    if (fetchTimes.length === 0)
      fetchTimes = refs.filter((r) => r.stat && r.path.startsWith('refs/remotes/') && r.path.endsWith('/HEAD')).map((r) => r.stat!.mtimeMs);
    const parts: FingerprintParts = {
      head: `${head}|${statKey(targetStat)}|${target ? statKey(csm.get('packed-refs')) : ''}`,
      index: statKey(gsm.get('index')),
      refs: `${statKey(csm.get('packed-refs'))}|${statKey(csm.get('reftable/tables.list'))}|${refs
        .filter((r) => !r.path.endsWith('.lock'))
        .map((r) => `${r.path}=${statKey(r.stat)}`)
        .join(',')}`,
      config: `${statKey(csm.get('config'))}|${statKey(gsm.get('config.worktree'))}`,
      operation: `${OPERATION_MARKERS.filter((f) => gsm.get(f)).join(',')}|${statKey(gsm.get('rebase-merge/msgnum'))}|${statKey(gsm.get('rebase-apply/next'))}`,
      fetch: fetchStats.map(statKey).join('|'),
      locks: locks.join(','),
      worktree: `${worktrees.map((w) => w.name).join(',')}|${otherHeads.map(statKey).join(',')}|${statKey(gsm.get('info/sparse-checkout'))}|${statKey(csm.get('info/sparse-checkout'))}|${statKey(csm.get('shallow'))}`,
    };
    return {
      parts,
      locks,
      headText,
      isShallow: !!csm.get('shallow'),
      lastFetchedAt: fetchTimes.length > 0 ? Math.max(...fetchTimes) : null,
    };
  }

  async snapshot(): Promise<RepoSnapshot> {
    return (await this.#snapshotWith()).snapshot;
  }

  /** A ref's commit and its upstream with the ahead / behind counts (`null` for what it has not got). */
  async #refAndUpstream(ref: string): Promise<{ oid: string | null; upstream: RepoSnapshot['upstream'] }> {
    const out = await this.#text([
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:track,nobracket)%1e',
      '--end-of-options',
      ref,
    ]);
    let oid: string | null = null;
    let upstream: RepoSnapshot['upstream'] = null;
    for (const rec of out.split('\x1e')) {
      const [name, o, up, remote, track] = rec.replace(/^\n/, '').split('\0');
      if (name !== ref) continue;
      oid = o ?? null;
      if (up) upstream = { name: shortRefName(up), remote: remote ?? '', ...parseTrack(track ?? '') };
    }
    return { oid, upstream };
  }

  /** The configured upstream of an unborn branch (`branch.<name>.remote` / `.merge`): every commit there is to pull. */
  async #unbornUpstream(branch: string): Promise<RepoSnapshot['upstream']> {
    if (branchNameProblem(branch)) return null;
    const [remote, merge] = await Promise.all([this.config(`branch.${branch}.remote`), this.config(`branch.${branch}.merge`)]);
    if (!remote || !merge?.startsWith('refs/heads/')) return null;
    const tracking = remote === '.' ? merge : `refs/remotes/${remote}/${merge.slice(11)}`;
    if (!(await this.#refExists(tracking))) return { name: shortRefName(tracking), remote: remote === '.' ? '' : remote, ahead: 0, behind: 0, gone: true };
    const behind = Number((await this.#text(['rev-list', '--count', '--end-of-options', tracking])).trim()) || 0;
    return { name: shortRefName(tracking), remote: remote === '.' ? '' : remote, ahead: 0, behind, gone: false };
  }

  async #snapshotWith(): Promise<{ snapshot: RepoSnapshot; parts: FingerprintParts }> {
    // Read before the state files, as in `operation()`: a marker set while this runs belongs to an operation the
    // fingerprint may not show yet.
    const marker = this.#d.markers.get(this.location.gitDir);
    const fp = await this.#fingerprint();
    const head = (fp.headText ?? '').trim();
    let branch: string | null = null;
    let oid: string | null = null;
    let upstream: RepoSnapshot['upstream'] = null;
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5);
      branch = shortRefName(ref);
      ({ oid, upstream } = await this.#refAndUpstream(ref));
      // An unborn branch (no commit yet: a clone of a repository that was empty then) has no ref to report, but the
      // upstream its config names counts: once fetched, Pull brings the first commits in.
      if (oid === null && upstream === null && ref.startsWith('refs/heads/')) upstream = await this.#unbornUpstream(ref.slice(11));
    } else if (isOid(head)) {
      oid = head;
    }
    const idle = fp.parts.operation.startsWith('|');
    // No operation in progress: the one GitEdit started ended (also in another tool), so its marker must not mark the
    // next one as GitEdit's (FR-GIT-14). Snapshots are how the app reads the operation, so it is dropped here too.
    if (idle && marker && this.#d.markers.get(this.location.gitDir) === marker) this.#d.markers.delete(this.location.gitDir);
    const operation = idle ? null : await this.operation();
    // A stopped rebase (a pull's) detaches HEAD, but the user is still on the branch being rebased (FR-GIT-14): its
    // upstream is the one to report, with the branch's counts (the branch moves only once the rebase is finished).
    if (branch === null && operation?.kind === 'rebase' && operation.branch && !branchNameProblem(operation.branch))
      upstream = (await this.#refAndUpstream(`refs/heads/${operation.branch}`)).upstream;
    const snapshot: RepoSnapshot = {
      location: this.location,
      head: { oid, branch, detached: branch === null },
      upstream,
      operation,
      locks: fp.locks,
      isShallow: fp.isShallow,
      lastFetchedAt: fp.lastFetchedAt,
      fingerprint: fingerprintString(fp.parts),
    };
    return { snapshot, parts: fp.parts };
  }

  onDidChange(cb: (e: RepoChange) => void): Disposable {
    const tracker = this.#ensureTracker();
    const unsubscribe = this.#changes.subscribe(cb);
    if (tracker.baseline === null) void tracker.check().catch(() => {});
    if (this.#d.watcher && !this.#watch) {
      this.#watch = this.#d.watcher.watch({ ignore: [], gitDir: true }, (batch) => {
        const events: GitDirEvent[] = [];
        for (const e of batch) {
          if (e.type === 'overflow') {
            void this.refresh();
            continue;
          }
          if (e.path.startsWith('.git/')) events.push({ type: e.type, path: e.path.slice(5) });
        }
        if (events.length > 0) this.ingestGitDirEvents(events);
      });
      this.#watch.catch(() => {
        this.#watch = null;
      });
    }
    return toDisposable(unsubscribe);
  }

  #ensureTracker(): RepoChangeTracker {
    if (this.#tracker) return this.#tracker;
    this.#tracker = new RepoChangeTracker({
      fingerprint: async () => (await this.#fingerprint()).parts,
      makeChange: async (kinds, _parts, ownOperation) => {
        const { snapshot } = await this.#snapshotWith();
        return { kinds: kinds as RepoChangeKind[], snapshot, ownOperation };
      },
      onChange: (e) => this.#changes.emit(e),
      onLockReleased: () => this.#wakeLockWaiters(),
    });
    return this.#tracker;
  }

  #wakeLockWaiters(): void {
    this.#lockReleases++;
    const waiters = [...this.#lockWaiters];
    this.#lockWaiters.clear();
    for (const w of waiters) w();
  }

  /**
   * Feeds watcher events of the git dirs (FR-GIT-13). Paths may be absolute host paths inside `gitDir`/`commonDir`,
   * worktree-relative `.git/...` paths (PAL watcher form) or paths relative to the git dir.
   */
  ingestGitDirEvents(events: readonly GitDirEvent[]): void {
    const mapped: GitDirEvent[] = [];
    for (const e of events) {
      const abs = /^(?:[A-Za-z]:)?[\\/]/.test(e.path);
      const p = abs || e.path.startsWith('.git/') ? toGitDirPath(this.location, e.path, true) : e.path;
      if (p !== null) mapped.push({ type: e.type, path: p });
    }
    const tracker = this.#ensureTracker();
    if (mapped.some((e) => e.type === 'delete' && e.path.endsWith('.lock'))) this.#wakeLockWaiters();
    tracker.ingest(mapped);
  }

  /**
   * Recomputes the fingerprint now (e.g. on window focus when no watcher runs); emits and returns a change if any. The
   * attributes {@link conflictMarkerSizes} knows are read again next time (the user's own attributes file may have
   * changed: no stat covers it).
   */
  refresh(): Promise<RepoChange | null> {
    this.#attributes = null;
    return this.#ensureTracker().check();
  }

  /**
   * Takes over change detection from `previous`, a CliRepo of the same repository this one replaces (the host reopens
   * a repository when the git program changes): this repo starts from the state `previous` last reported, so its next
   * {@link refresh} (or watcher batch) reports what changed since, including a change `previous` had seen but not
   * reported yet. Call it before {@link onDidChange}; no-op when `previous` never checked.
   */
  continueChangesFrom(previous: CliRepo): void {
    const baseline = previous.#tracker?.baseline;
    if (baseline) this.#ensureTracker().setBaseline(baseline);
  }

  async operation(): Promise<OperationState | null> {
    const g = this.#d.gitFs;
    // Read before the state files: a marker set while this call runs belongs to an operation it may not see yet.
    const marker = this.#d.markers.get(this.location.gitDir);
    const names = [
      'rebase-merge',
      'rebase-apply',
      'rebase-apply/applying',
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'sequencer',
      'BISECT_LOG',
    ] as const;
    const st = await g.statMany([...names]);
    const has = (n: (typeof names)[number]) => !!st[names.indexOf(n)];
    const headText = ((await this.#readState(g, 'HEAD')) ?? '').trim();
    const currentLabel = headText.startsWith('ref: ') ? shortRefName(headText.slice(5)) : headText.slice(0, 7);
    const read = async (p: string) => ((await this.#readState(g, p)) ?? '').trim();

    let kind: OperationKind | null = null;
    let incoming: string | undefined;
    let ours = currentLabel;
    let theirs = '';
    let onto: string | undefined;
    let origHead: string | undefined;
    let branch: string | undefined;
    let step: { current: number; total: number } | undefined;
    let message: string | undefined;

    if (has('rebase-merge') || (has('rebase-apply') && !has('rebase-apply/applying'))) {
      kind = 'rebase';
      const dir = has('rebase-merge') ? 'rebase-merge' : 'rebase-apply';
      const [headName, ontoOid, a, b, picking, orig] = await Promise.all([
        read(`${dir}/head-name`),
        read(`${dir}/onto`),
        read(dir === 'rebase-merge' ? `${dir}/msgnum` : `${dir}/next`),
        read(dir === 'rebase-merge' ? `${dir}/end` : `${dir}/last`),
        read('REBASE_HEAD'),
        read(`${dir}/orig-head`),
      ]);
      onto = ontoOid || undefined;
      if (isOid(orig)) origHead = orig;
      // The commit being replayed when the rebase stopped (its conflicts are that commit's).
      if (isOid(picking)) incoming = picking;
      // During a rebase git swaps the sides: "ours" is the branch being rebased onto, "theirs" the replayed commits.
      ours = onto ? await this.#labelFor(onto) : currentLabel;
      theirs = headName.startsWith('refs/') ? shortRefName(headName) : headName || 'rebased commits';
      if (headName.startsWith('refs/heads/')) branch = headName.slice('refs/heads/'.length);
      if (a && b) step = { current: Number(a), total: Number(b) };
      const msg = await this.#readState(g, 'rebase-merge/message');
      if (msg) message = msg;
    } else if (has('rebase-apply')) {
      kind = 'am';
      theirs = 'patch';
    } else if (has('MERGE_HEAD')) {
      kind = 'merge';
      incoming = (await read('MERGE_HEAD')).split('\n')[0] || undefined;
      const msg = await this.#readState(g, 'MERGE_MSG');
      if (msg !== null) message = msg;
    } else if (has('CHERRY_PICK_HEAD') || has('REVERT_HEAD') || has('sequencer')) {
      const pick = has('CHERRY_PICK_HEAD') ? 'CHERRY_PICK_HEAD' : has('REVERT_HEAD') ? 'REVERT_HEAD' : null;
      if (pick) {
        kind = pick === 'CHERRY_PICK_HEAD' ? 'cherry-pick' : 'revert';
        incoming = (await read(pick)) || undefined;
      } else {
        const todo = await read('sequencer/todo');
        kind = /^revert\b/m.test(todo) && !/^pick\b/m.test(todo) ? 'revert' : 'cherry-pick';
      }
      theirs = incoming ? incoming.slice(0, 7) : kind;
      const msg = await this.#readState(g, 'MERGE_MSG');
      if (msg !== null) message = msg;
    } else if (has('BISECT_LOG')) {
      kind = 'bisect';
      theirs = 'bisect';
    }
    if (!kind) {
      // The operation GitEdit started ended (also in another tool): its marker must not mark the next one as GitEdit's.
      if (marker && this.#d.markers.get(this.location.gitDir) === marker) this.#d.markers.delete(this.location.gitDir);
      return null;
    }
    const ids = { kind, ...(incoming ? { incoming } : {}), ...(onto ? { onto } : {}), ...(origHead ? { origHead } : {}) };
    // The marker counts only for the operation it was set for. Another one in progress was started in another tool
    // after GitEdit's ended, maybe while the repository was closed (the markers outlive that, and no snapshot saw it
    // end): it is not GitEdit's, and the ended one's marker must not mark a later one as GitEdit's either.
    const own = marker?.kind === kind && marker.id === operationId(ids) ? marker : undefined;
    if (marker && !own && this.#d.markers.get(this.location.gitDir) === marker) this.#d.markers.delete(this.location.gitDir);
    if (kind === 'merge') theirs = own ? own.theirsLabel : (labelFromMergeMsg(message ?? '') ?? (incoming ? await this.#labelFor(incoming) : 'incoming'));
    return {
      kind,
      ...(incoming ? { incoming } : {}),
      oursLabel: ours,
      theirsLabel: theirs,
      ...(onto ? { onto } : {}),
      ...(step ? { step } : {}),
      ...(origHead ? { origHead } : {}),
      ...(branch ? { branch } : {}),
      ...(message !== undefined ? { message } : {}),
      startedByGitEdit: !!own,
    };
  }

  /** Branch name pointing at `oid` (local first, then remote), else the short oid. */
  async #labelFor(oid: string): Promise<string> {
    if (!isOid(oid)) return oid;
    try {
      const out = await this.#text(['for-each-ref', '--format=%(refname)', `--points-at=${oid}`, 'refs/heads', 'refs/remotes']);
      const refs = splitLines(out).filter((r) => !r.endsWith('/HEAD'));
      const local = refs.find((r) => r.startsWith('refs/heads/'));
      const any = local ?? refs[0];
      if (any) return shortRefName(any);
    } catch {
      // fall through
    }
    return oid.slice(0, 7);
  }

  async identity(): Promise<GitIdentity> {
    const [list, hooksPath] = await Promise.all([this.#raw(['config', '-z', '--list']), this.#text(['rev-parse', '--git-path', 'hooks'])]);
    const cfg = new Map<string, string>();
    for (const rec of splitNul(utf8(list.stdout))) {
      const nl = rec.indexOf('\n');
      const key = (nl < 0 ? rec : rec.slice(0, nl)).toLowerCase();
      cfg.set(key, nl < 0 ? 'true' : rec.slice(nl + 1));
    }
    let commitTemplate: string | null = null;
    if (cfg.has('commit.template')) {
      const path = (await this.#raw(['config', '--path', '--get', 'commit.template'])).stdout;
      const abs = this.#absolute(utf8(path).trim());
      commitTemplate = await this.#readHostFile(abs);
    }
    const boolish = (v: string | undefined) => v !== undefined && /^(true|yes|on|1)$/i.test(v);
    const rebase = cfg.get('pull.rebase');
    const ff = cfg.get('pull.ff');
    let pullStrategy: GitIdentity['pullStrategy'] = null;
    if (rebase !== undefined) pullStrategy = /^(false|no|off|0)$/i.test(rebase) ? (ff === 'only' ? 'ff-only' : 'merge') : 'rebase';
    else if (ff !== undefined) pullStrategy = ff === 'only' ? 'ff-only' : 'merge';
    const fmt = cfg.get('gpg.format');
    const signingFormat: 'openpgp' | 'ssh' | 'x509' = fmt === 'ssh' ? 'ssh' : fmt === 'x509' ? 'x509' : 'openpgp';
    return {
      name: cfg.get('user.name') ?? null,
      email: cfg.get('user.email') ?? null,
      commitTemplate,
      signing: {
        enabled: boolish(cfg.get('commit.gpgsign')),
        format: cfg.has('user.signingkey') || boolish(cfg.get('commit.gpgsign')) || fmt ? signingFormat : null,
      },
      pullStrategy,
      hooks: await this.#listHooks(this.#absolute(hooksPath.trim())),
    };
  }

  #absolute(p: string): string {
    if (/^(?:[A-Za-z]:)?[\\/]/.test(p)) return p;
    return `${this.location.root.replace(/[\\/]+$/, '')}/${p}`;
  }

  async #readHostFile(abs: string): Promise<string | null> {
    try {
      const { parent, name } = splitHost(abs);
      const fs = await this.#d.openFileSystem(parent);
      return utf8(await fs.readFile(name));
    } catch {
      return null;
    }
  }

  async #listHooks(dir: string): Promise<string[]> {
    try {
      const fs = await this.#d.openFileSystem(dir);
      const entries = await fs.readDir('');
      return entries.filter((e) => e.kind !== 'dir' && HOOK_NAMES.includes(e.name)).map((e) => e.name);
    } catch {
      return [];
    }
  }

  async config(key: string): Promise<string | null> {
    if (!/^[A-Za-z0-9][\w.-]*(?:\.[^\n\0]*)?$/.test(key) || key.startsWith('-'))
      throw new GitEditError('INVALID_ARGUMENT', `"${key}" is not a valid config key.`);
    const r = await this.#git(['config', '--get', '--end-of-options', key], { okExit: [0, 1] });
    return r.exitCode === 0 ? utf8(r.stdout).replace(/\n$/, '') : null;
  }

  /**
   * {@link Repo.conflictMarkerSizes}: git's answer (`check-attr --stdin -z conflict-marker-size`, git's spelling of each
   * path) for the paths it does not know yet, in one call. An answer is kept while the `.gitattributes` of the path's
   * folders, `info/attributes`, `config` and `config.worktree` keep their stat (looked at on every call: one `statMany`
   * per file system), until {@link refresh}.
   */
  async conflictMarkerSizes(paths: readonly RelPath[], o: { signal?: AbortSignal } = {}): Promise<Map<RelPath, number>> {
    assertSafePaths(paths);
    const out = new Map<RelPath, number>();
    const wanted = [...new Set(paths)];
    if (wanted.length === 0) return out;
    const folders = attributeFolders(wanted);
    const [common, own, files] = await Promise.all([
      this.#d.commonFs.statMany(['info/attributes', 'config']),
      this.#d.gitFs.statMany(['config.worktree']),
      this.#d.worktreeFs.statMany(folders.map((d) => (d === '' ? '.gitattributes' : `${d}/.gitattributes`))),
    ]);
    const sources = [...common, ...own].map(statKey).join('|');
    let cache = this.#attributes;
    // A changed source: every answer may have changed (a folder's file only those below it, but they are few).
    if (!cache || cache.sources !== sources || folders.some((d, i) => (cache!.folders.get(d) ?? statKey(files[i])) !== statKey(files[i]))) {
      cache = { sources, folders: new Map(), sizes: new Map() };
      this.#attributes = cache;
    }
    for (const [i, d] of folders.entries()) cache.folders.set(d, statKey(files[i]));
    const missing = wanted.filter((p) => !cache.sizes.has(p));
    if (missing.length > 0) {
      const spelled = await this.#spell(missing);
      throwIfAborted(o.signal);
      const r = await this.#git(['check-attr', '--stdin', '-z', 'conflict-marker-size'], {
        stdin: spelled.map((p) => `${p}\0`).join(''),
        ...(o.signal ? { signal: o.signal } : {}),
      });
      const rows = parseCheckAttr(r.stdout);
      if (rows.length !== missing.length || rows.some((row, i) => row.path !== spelled[i] || row.attr !== 'conflict-marker-size'))
        throw new GitEditError('GIT_FAILED', 'git check-attr answered for other paths than it was asked for.', {
          details: { asked: missing.length, answers: rows.length },
        });
      for (const [i, row] of rows.entries()) cache.sizes.set(missing[i]!, conflictMarkerSize(row.value));
    }
    for (const p of wanted) {
      const n = cache.sizes.get(p);
      if (n !== null && n !== undefined) out.set(p, n);
    }
    return out;
  }

  // --- working tree / index ------------------------------------------------------------------------------------------

  async status(o: { pathspec?: readonly RelPath[]; signal?: AbortSignal } = {}): Promise<StatusEntry[]> {
    if (o.pathspec) assertSafePaths(o.pathspec);
    const args = ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--find-renames'];
    const sig = o.signal ? { signal: o.signal } : {};
    if (!o.pathspec || o.pathspec.length === 0) return this.#submoduleHeads(parseStatusV2((await this.#git(args, sig)).stdout).entries, sig);
    const groups = chunkArgs(variantPathspecs(o.pathspec));
    if (groups.length === 1) return this.#submoduleHeads(parseStatusV2((await this.#git([...args, '--', ...groups[0]!], sig)).stdout).entries, sig);
    // Long pathspec lists run in groups (command-line length); merge them in git's path order.
    const byKey = new Map<string, StatusEntry>();
    for (const g of groups) {
      for (const e of parseStatusV2((await this.#git([...args, '--', ...g], sig)).stdout).entries) byKey.set(`${e.path}\0${e.origPath ?? ''}`, e);
    }
    return this.#submoduleHeads(
      [...byKey.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      sig,
    );
  }

  /**
   * The commit checked out in each submodule that has another one than the index's (`submoduleChanges.worktreeOid`):
   * status does not say which, and `diff-files` shows zeros for it.
   */
  async #submoduleHeads(entries: StatusEntry[], sig: { signal?: AbortSignal }): Promise<StatusEntry[]> {
    return Promise.all(
      entries.map(async (e) => {
        if (!e.submoduleChanges?.commit) return e;
        const r = await this.#git(['-C', e.path, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { okExit: [0, 1, 128], ...sig });
        const oid = utf8(r.stdout).trim();
        return r.exitCode === 0 && isOid(oid) ? { ...e, submoduleChanges: { ...e.submoduleChanges, worktreeOid: oid } } : e;
      }),
    );
  }

  async stage(paths: readonly RelPath[]): Promise<void> {
    assertSafePaths(paths);
    if (paths.length === 0) return Promise.resolve();
    return this.#write(async () => {
      const args = ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'];
      const r = await this.#raw(args, { stdin: pathspecStdin(await this.#spell(paths)) });
      if (r.exitCode === 0) return;
      // git stages the other paths and exits 1 for paths matched by .gitignore: say which ones were left out.
      const m = /The following paths are ignored by one of your \.gitignore files:\n([\s\S]*?)(?:\nhint:|$)/.exec(r.stderr);
      if (m) {
        const ignored = splitLines(m[1]!.replace(/\r/g, ''))
          .map((l) => nfc(l.trim()))
          .filter((l) => l !== '');
        const what = ignored.length === 1 ? 'This file is ignored by .gitignore and was' : 'These files are ignored by .gitignore and were';
        throw new GitEditError('INVALID_PATH', `${what} not staged: ${ignored.join(', ')}.`, {
          details: { ignored, stderr: r.stderr.slice(0, 4096) },
        });
      }
      throw gitFailure(args, r.exitCode, r.stderr);
    });
  }

  async unstage(paths: readonly RelPath[]): Promise<void> {
    assertSafePaths(paths);
    if (paths.length === 0) return Promise.resolve();
    return this.#write(async () => {
      const head = await this.#headOid();
      const spelled = await this.#spell(paths);
      if (head === null)
        await this.#git(['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: pathspecStdin(spelled) });
      else await this.#git(['restore', '--staged', '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: pathspecStdin(spelled) });
    });
  }

  async discard(paths: readonly RelPath[]): Promise<void> {
    assertSafePaths(paths);
    if (paths.length === 0) return Promise.resolve();
    return this.#write(async () => {
      const entries = await this.status({ pathspec: paths });
      const untracked = entries.filter((e) => e.kind === 'untracked').map((e) => e.path);
      const unmerged = entries.filter((e) => e.kind === 'unmerged').map((e) => e.path);
      if (unmerged.length > 0)
        throw new GitEditError('MERGE_CONFLICT', 'Resolve or abort the conflict before discarding these files.', { details: { paths: unmerged } });
      const tracked = entries.filter((e) => e.kind === 'tracked' && e.worktree !== 'unmodified').map((e) => e.path);
      if (tracked.length > 0)
        await this.#git(['restore', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: pathspecStdin(await this.#spell(tracked)) });
      if (untracked.length > 0) {
        // `clean` has no --pathspec-from-file: keep each command line short enough for Windows.
        for (const g of chunkArgs((await this.#spell(untracked)).map(literalPathspec))) await this.#git(['clean', '-f', '-q', '--', ...g]);
      }
    });
  }

  /**
   * Restores files from a revision with git's filters applied (FR-GIT-09 "restore", IMPLEMENTATION 3.7 "restore
   * --source"). `staged` also updates the index.
   */
  async restore(paths: readonly RelPath[], o: { source: Rev; staged?: boolean }): Promise<void> {
    assertSafePaths(paths);
    assertSafeRev(o.source);
    if (paths.length === 0) return Promise.resolve();
    return this.#write(async () => {
      await this.#git(['restore', `--source=${o.source}`, '--worktree', ...(o.staged ? ['--staged'] : []), '--pathspec-from-file=-', '--pathspec-file-nul'], {
        stdin: pathspecStdin(await this.#spell(paths, { rev: o.source, tree: true })),
      });
    });
  }

  async move(from: RelPath, to: RelPath): Promise<void> {
    assertSafePath(from);
    assertSafePath(to);
    return this.#write(async () => {
      const parent = to.includes('/') ? to.slice(0, to.lastIndexOf('/')) : '';
      if (parent) await this.#d.worktreeFs.mkdir(parent, { recursive: true });
      const [src] = await this.#spell([from]);
      const tracked = (await this.#text(['ls-files', '-z', '--', literalPathspec(src!)])) !== '';
      if (!tracked) {
        // Never replace an existing file: git mv refuses that too.
        if ((await this.#d.worktreeFs.stat(to)) && from.toLowerCase() !== to.toLowerCase()) {
          throw new GitEditError('ALREADY_EXISTS', `${to} already exists.`, { details: { from, to } });
        }
        await this.#d.worktreeFs.rename(from, to);
        return;
      }
      const r = await this.#raw(['mv', '--', src!, to]);
      if (r.exitCode === 0) return;
      if (from.toLowerCase() === to.toLowerCase() && from !== to) {
        // Case-only rename on a case-insensitive volume: go through an intermediate name.
        const tmp = `${to}.gitedit-mv-${randomTag()}`;
        await this.#git(['mv', '--', src!, tmp]);
        await this.#git(['mv', '--', tmp, to]);
        return;
      }
      throw gitFailure(['mv'], r.exitCode, r.stderr);
    });
  }

  async recordMoves(moves: readonly { from: RelPath; to: RelPath }[]): Promise<void> {
    for (const m of moves) {
      assertSafePath(m.from);
      assertSafePath(m.to);
    }
    if (moves.length === 0) return Promise.resolve();
    return this.#write(async () => {
      const listed: string[] = [];
      for (const g of chunkArgs(variantPathspecs(moves.map((m) => m.from))))
        for (const rec of splitNul(utf8((await this.#git(['ls-files', '-s', '-z', '--', ...g])).stdout))) listed.push(rec);
      const zero = '0'.repeat(this.location.objectFormat === 'sha256' ? 64 : 40);
      let info = '';
      const targets: string[] = [];
      for (const rec of listed) {
        // `<mode> <oid> <stage>\t<path>`; keep git's spelling of the old path so the old entry is really removed.
        const tab = rec.indexOf('\t');
        const [mode, oid, stage] = rec.slice(0, tab).split(' ');
        if (tab < 0 || stage !== '0') continue;
        const raw = rec.slice(tab + 1);
        const path = nfc(raw);
        const m = moves.find((x) => path === nfc(x.from) || path.startsWith(`${nfc(x.from)}/`));
        if (!m) continue;
        const to = m.to + path.slice(nfc(m.from).length);
        info += `0 ${zero}\t${raw}\0${mode} ${oid} 0\t${to}\0`;
        targets.push(to);
      }
      if (info === '') return;
      await this.#git(['update-index', '-z', '--index-info'], { stdin: info });
      // Record stat info for unchanged files so status does not re-hash them (no-op for edited ones).
      for (const g of chunkArgs(targets.map(literalPathspec))) await this.#raw(['add', '--refresh', '--', ...g]);
    });
  }

  async *indexEntries(prefix?: RelPath): AsyncIterable<{ path: RelPath; oid: Oid; mode: string; stage: 0 | 1 | 2 | 3 }> {
    if (prefix) assertSafePath(prefix);
    const out = await this.#git(['ls-files', '-s', '-z', ...(prefix ? ['--', ...variantPathspecs([prefix])] : [])]);
    for (const e of parseLsFilesStage(out.stdout)) yield e;
  }

  // --- objects -------------------------------------------------------------------------------------------------------

  /** `resolve(rev)`: revision -> commit oid. `resolve(path, r)`: conflict resolution (see {@link resolveConflict}). */
  resolve(rev: Rev): Promise<Oid>;
  resolve(path: RelPath, r: { content: Uint8Array } | { take: 'base' | 'ours' | 'theirs' } | { delete: true }): Promise<void>;
  resolve(a: string, r?: { content: Uint8Array } | { take: 'base' | 'ours' | 'theirs' } | { delete: true }): Promise<Oid | void> {
    return r === undefined ? this.#resolveRev(a) : this.resolveConflict(a, r);
  }

  async #resolveRev(rev: Rev): Promise<Oid> {
    assertSafeRev(rev);
    const r = await this.#git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { okExit: [0, 1, 128] });
    const oid = utf8(r.stdout).trim();
    if (r.exitCode !== 0 || !isOid(oid)) throw new GitEditError('INVALID_REF', `git does not know "${rev}".`, { details: { rev } });
    return oid;
  }

  async #headOid(): Promise<string | null> {
    const r = await this.#git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { okExit: [0, 1, 128] });
    const oid = utf8(r.stdout).trim();
    return r.exitCode === 0 && isOid(oid) ? oid : null;
  }

  /**
   * Blob at `rev:path` in repository form (no smudge/EOL conversion), via the long-lived `cat-file` process.
   * `filters: true` returns the bytes as a checkout would write them (`cat-file --filters`: EOL, smudge, LFS).
   */
  async readBlob(rev: Rev, path: RelPath, o: { filters?: boolean } = {}): Promise<{ oid: Oid; bytes: Uint8Array }> {
    assertSafePath(path);
    if (rev === WORKTREE_REV) throw new GitEditError('INVALID_ARGUMENT', 'Read working-tree files through the file system.');
    if (rev !== INDEX_REV) assertSafeRev(rev);
    const specFor = (p: string) => (rev === INDEX_REV ? `:0:${p}` : `${rev}:${p}`);
    const read = async (s: string) => {
      if (rev !== INDEX_REV) return this.#cat.read(s);
      // The long-lived cat-file process keeps the index it read first (git loads it once per process), so after a
      // stage, unstage or commit `:0:path` would still name the old blob: the staged blob is found in a new process,
      // then read (an object never changes) through the long-lived one.
      const r = await this.#git(['rev-parse', '--verify', '--quiet', '--end-of-options', s], { okExit: [0, 1, 128] });
      const oid = utf8(r.stdout).trim();
      return r.exitCode === 0 && isOid(oid) ? this.#cat.read(oid) : null;
    };
    let spec = specFor(path);
    let obj = await read(spec);
    if (!obj && pathVariants(path).length > 1) {
      // git may store the name in another Unicode normalization (NFD from macOS).
      const [raw] = await this.#spell([path], rev === INDEX_REV ? {} : { rev, tree: true }).catch(() => [path]);
      if (raw !== undefined && raw !== path) {
        spec = specFor(raw);
        obj = await read(spec);
      }
    }
    if (!obj || obj.type !== 'blob') {
      if (rev !== INDEX_REV && !obj) await this.#resolveRev(rev);
      throw new GitEditError('NOT_FOUND', `${path} does not exist at ${rev === INDEX_REV ? 'the staged version' : rev}.`, { details: { rev, path } });
    }
    if (!o.filters) return { oid: obj.oid, bytes: obj.bytes };
    const r = await this.#git(['cat-file', '--filters', spec]);
    return { oid: obj.oid, bytes: r.stdout };
  }

  async *readBlobs(oids: readonly Oid[], o: { signal?: AbortSignal } = {}): AsyncIterable<[Oid, Uint8Array]> {
    const valid = oids.filter(isOid);
    const results = this.#cat.readMany(valid);
    for (const p of results) p.catch(() => {});
    for (let i = 0; i < valid.length; i++) {
      throwIfAborted(o.signal);
      const obj = await results[i]!;
      if (obj && obj.type === 'blob') yield [valid[i]!, obj.bytes];
    }
  }

  async *listTree(rev: Rev, prefix?: RelPath): AsyncIterable<{ path: RelPath; oid: Oid; mode: string }> {
    assertSafeRev(rev);
    if (prefix) assertSafePath(prefix);
    const spec = prefix ? `${rev}:${(await this.#spell([prefix], { rev, tree: true }))[0]!}` : rev;
    const out = await this.#git(['ls-tree', '-r', '-z', '--end-of-options', spec]);
    for (const e of parseLsTree(out.stdout, prefix ?? '')) yield { path: e.path, oid: e.oid, mode: e.mode };
  }

  // --- history and diff ----------------------------------------------------------------------------------------------

  async *log(o: LogOptions): AsyncIterable<CommitInfo> {
    const rev = o.rev ?? 'HEAD';
    assertSafeRev(rev);
    if (o.paths) assertSafePaths(o.paths);
    if (o.follow && (!o.paths || o.paths.length !== 1)) throw new GitEditError('INVALID_ARGUMENT', 'Following renames needs exactly one path.');
    if (o.follow && o.allRefs) throw new GitEditError('INVALID_ARGUMENT', 'Following renames needs one start revision.');
    const unborn = (await this.#headOid()) === null;
    if (rev === 'HEAD' && unborn && !o.allRefs) return;
    // Every ref (FR-GIT-16): with no branch, remote or tag and an unborn HEAD git would fall back to HEAD and fail.
    if (
      o.allRefs &&
      unborn &&
      (await this.#git(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])).stdout.length === 0
    )
      return;
    const skip = o.cursor ? Number(o.cursor) : 0;
    if (!Number.isInteger(skip) || skip < 0) throw new GitEditError('INVALID_ARGUMENT', 'Invalid history cursor.');
    const nameStatus = o.nameStatus || o.follow;
    const args = ['log', '-z', `--format=${LOG_FORMAT}`, '--no-color', '--no-ext-diff', '--no-textconv', '--encoding=UTF-8'];
    if (nameStatus) args.push('--name-status', '-M');
    if (o.follow) args.push('--follow');
    if (o.limit !== undefined) args.push(`--max-count=${Math.max(0, Math.floor(o.limit))}`);
    if (skip > 0) args.push(`--skip=${skip}`);
    if (o.grep) args.push('--regexp-ignore-case', '--fixed-strings', `--grep=${o.grep}`);
    if (o.order === 'date') args.push('--date-order');
    else if (o.order === 'topo') args.push('--topo-order');
    if (o.allRefs) {
      args.push('--branches', '--remotes', '--tags', '--end-of-options');
      if (!unborn) args.push('HEAD');
      args.push('--');
    } else args.push('--end-of-options', rev, '--');
    // A file moved in the index but not committed yet (GitEdit stages its own moves) is not at HEAD under its new name:
    // from HEAD the walk starts at the name it has there, so its history shows right after the move (FR-GIT-08).
    const followed = o.follow ? o.paths![0]! : undefined;
    const start = followed !== undefined && rev === 'HEAD' ? ((await this.#stagedRenameSource(followed, o.signal)) ?? followed) : followed;
    // --follow takes exactly one pathspec: git's spelling of the file at `rev`; otherwise match either spelling.
    if (start !== undefined) args.push(literalPathspec((await this.#spell([start], { rev, tree: true }).catch(() => [start]))[0]!));
    else if (o.paths) args.push(...variantPathspecs(o.paths));
    let current = start;
    for await (const rec of this.#streamLogRecords(args, o.signal)) {
      const c = parseLogRecord(rec);
      if (!c) continue;
      let out: CommitInfo = c;
      if (current !== undefined) {
        const ch = c.changes?.find((x) => x.path === current) ?? c.changes?.[0];
        const at = ch?.path ?? current;
        current = ch && (ch.status === 'R' || ch.status === 'C') && ch.oldPath ? ch.oldPath : at;
        out = { ...out, pathAtCommit: at };
      }
      if (o.nameStatus && !out.changes) out = { ...out, changes: [] };
      if (!o.nameStatus && out.changes) {
        const { changes: _c, ...rest } = out;
        out = rest;
      }
      yield out;
    }
  }

  /** The path `path` was renamed from in the index since HEAD (`diff-index --cached -M`), `null` when it was not. */
  async #stagedRenameSource(path: RelPath, signal?: AbortSignal): Promise<RelPath | null> {
    const staged = await this.diffTrees('HEAD', INDEX_REV, { renames: true, ...(signal ? { signal } : {}) });
    const key = path.normalize('NFC');
    return staged.find((x) => x.status === 'R' && x.path === key)?.oldPath ?? null;
  }

  /** One page of {@link log} with a cursor for the next page (`null` at the end). */
  async logPage(o: LogOptions & { limit: number }): Promise<Page<CommitInfo>> {
    const items: CommitInfo[] = [];
    for await (const c of this.log({ ...o, limit: o.limit + 1 })) items.push(c);
    const skip = o.cursor ? Number(o.cursor) : 0;
    const more = items.length > o.limit;
    return { items: more ? items.slice(0, o.limit) : items, cursor: more ? String(skip + o.limit) : null };
  }

  /**
   * Streams `git log --format=LOG_FORMAT` stdout split into records ({@link LogRecordSplitter}: a `\x1e` inside a
   * commit message never splits a record). Kills git if the consumer stops early.
   */
  async *#streamLogRecords(args: readonly string[], signal?: AbortSignal): AsyncGenerator<string> {
    throwIfAborted(signal);
    const h = this.#exec.spawn(args, { cwd: this.location.root, ...(signal ? { signal } : {}) });
    const decoder = new TextDecoder('utf-8');
    const queue: string[] = [];
    let stderr = '';
    let wake: (() => void) | null = null;
    let exit: { exitCode: number } | null = null;
    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    const splitter = new LogRecordSplitter();
    h.onStdout((chunk) => {
      for (const rec of splitter.push(decoder.decode(chunk, { stream: true }))) queue.push(rec);
      notify();
    });
    h.onStderr((t) => {
      stderr = (stderr + t).slice(-8192);
    });
    void h.exited.then(
      (e) => {
        exit = e;
        notify();
      },
      () => {
        exit = { exitCode: -1 };
        notify();
      },
    );
    const onAbort = () => h.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    let finished = false;
    try {
      for (;;) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (exit) break;
        await new Promise<void>((r) => {
          wake = r;
        });
        throwIfAborted(signal);
      }
      for (const rec of [...splitter.push(decoder.decode()), ...splitter.end()]) queue.push(rec);
      while (queue.length > 0) yield queue.shift()!;
      const code = (exit as { exitCode: number } | null)?.exitCode ?? 0;
      throwIfAborted(signal);
      if (code !== 0) throw gitFailure(args, code, stderr);
      finished = true;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (!finished && !exit) h.kill();
    }
  }

  async #emptyTreeOid(): Promise<string> {
    this.#emptyTree ??= this.#text(['hash-object', '-t', 'tree', '--stdin'], { stdin: '' }).then((s) => s.trim());
    return this.#emptyTree;
  }

  /** `a` as a tree-ish for diffs: an unborn `HEAD` becomes the empty tree. */
  async #treeish(a: Rev): Promise<string> {
    assertSafeRev(a);
    if (a === 'HEAD' && (await this.#headOid()) === null) return this.#emptyTreeOid();
    return a;
  }

  async diffTrees(
    a: Rev,
    b: Rev,
    o: { pathspec?: readonly RelPath[]; renames?: boolean; numstat?: boolean; signal?: AbortSignal } = {},
  ): Promise<FileChange[]> {
    if (o.pathspec) assertSafePaths(o.pathspec);
    const flags = ['-z', '--raw', o.renames === false ? '--no-renames' : '-M', ...(o.numstat ? ['--numstat'] : []), '--no-ext-diff', '--no-textconv'];
    const sig = o.signal ? { signal: o.signal } : {};
    if (a === WORKTREE_REV || (a === INDEX_REV && b !== WORKTREE_REV)) {
      throw new GitEditError('INVALID_ARGUMENT', 'The working tree or index can only be the second side of a diff (or index vs. working tree).');
    }
    if (b !== WORKTREE_REV && b !== INDEX_REV) assertSafeRev(b);
    const ta = await this.#treeish(a);
    const tb = b === WORKTREE_REV || b === INDEX_REV ? b : await this.#treeish(b);
    // Long pathspec lists run in groups (Windows command-line length); renames are only paired within a group.
    const changes: FileChange[] = [];
    for (const group of chunkArgs(variantPathspecs(o.pathspec ?? []))) {
      const tail = ['--', ...group];
      if (tb === WORKTREE_REV) {
        const cmd = a === INDEX_REV ? ['diff-files', ...flags, ...tail] : ['diff-index', ...flags, '--end-of-options', ta, ...tail];
        const [diff, others] = await Promise.all([this.#git(cmd, sig), this.#git(['ls-files', '--others', '--exclude-standard', '-z', ...tail], sig)]);
        for (const c of parseRawDiff(diff.stdout)) changes.push(c);
        for (const p of splitNul(utf8(others.stdout))) changes.push({ status: 'A', path: nfc(p) });
      } else if (tb === INDEX_REV) {
        for (const c of parseRawDiff((await this.#git(['diff-index', '--cached', ...flags, '--end-of-options', ta, ...tail], sig)).stdout)) changes.push(c);
      } else {
        for (const c of parseRawDiff((await this.#git(['diff-tree', '-r', ...flags, '--end-of-options', ta, tb, ...tail], sig)).stdout)) changes.push(c);
      }
    }
    return changes;
  }

  async mergeBase(a: Rev, b: Rev): Promise<Oid | null> {
    assertSafeRev(a);
    assertSafeRev(b);
    const r = await this.#git(['merge-base', '--end-of-options', a, b], { okExit: [0, 1] });
    const oid = utf8(r.stdout).trim();
    return r.exitCode === 0 && isOid(oid) ? oid : null;
  }

  async countCommits(from: Rev, to: Rev): Promise<number> {
    assertSafeRev(from);
    assertSafeRev(to);
    return Number((await this.#text(['rev-list', '--count', '--end-of-options', `${from}..${to}`])).trim());
  }

  async blame(rev: Rev, path: RelPath): Promise<BlameRange[]> {
    assertSafeRev(rev);
    assertSafePath(path);
    // `blame` does not honour --end-of-options; `rev` is validated (no leading "-") and the path follows `--`.
    const [raw] = await this.#spell([path], { rev, tree: true });
    const out = await this.#git(['blame', '--porcelain', rev, '--', raw!]);
    return parseBlamePorcelain(out.stdout, raw!);
  }

  // --- commits -------------------------------------------------------------------------------------------------------

  async commit(o: CommitOptions): Promise<CommitResult> {
    if (o.only) assertSafePaths(o.only);
    return this.#write(async () => {
      const only = o.only && o.only.length > 0 ? await this.#spell(o.only) : null;
      // With paths, stdin carries the pathspec list (no command-line limit) and the message goes in one argument.
      const args = only ? ['commit', `--message=${o.message}`] : ['commit', '-F', '-'];
      if (o.signoff) args.push('--signoff');
      if (o.sign === true) args.push('-S');
      else if (o.sign === false) args.push('--no-gpg-sign');
      if (o.amend) args.push('--amend');
      if (only) args.push('--only', '--pathspec-from-file=-', '--pathspec-file-nul');
      return this.#commitLike(args, {
        stdin: only ? pathspecStdin(only) : o.message,
        ...(o.signal ? { signal: o.signal } : {}),
        ...(o.onOutput ? { onOutput: o.onOutput } : {}),
      });
    });
  }

  /**
   * Runs a commit-producing command with streamed hook output (trace2 events identify hooks) and builds the result.
   *
   * `user.useConfigOnly`: without it, git makes up a missing name or email from the system (the account's full name,
   * `user@host.domain` when the machine has a domain name) and commits with it, so a user who never told git who they
   * are publishes their account and machine name in every commit, while the commit form says the name and email are not
   * set. With it, git refuses like on a machine without a domain name, and the user gets "Tell git your name and email"
   * (FR-GIT-02). `GIT_AUTHOR_*` / `GIT_COMMITTER_*` in the environment still count.
   */
  async #commitLike(args: readonly string[], o: { stdin?: string; signal?: AbortSignal; onOutput?: (line: string) => void }): Promise<CommitResult> {
    let hooks = new HookTracker(o.onOutput);
    const r = await this.#raw(['-c', 'user.useConfigOnly=true', ...args], {
      ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      env: { GIT_TRACE2_EVENT: '2', GIT_EDITOR: 'true' },
      onStderr: (t) => hooks.feed(t),
      // A lock retry runs git again: only the last attempt's hooks and messages count.
      onRetry: () => {
        hooks = new HookTracker(o.onOutput);
      },
    });
    hooks.end();
    if (r.exitCode !== 0) {
      const failed = hooks.failedHook();
      const stdout = utf8(r.stdout);
      if (failed) {
        throw new GitEditError('HOOK_FAILED', `The ${failed.name} hook stopped the commit.`, {
          details: { hook: failed.name, output: failed.output.slice(-4096), exitCode: r.exitCode },
        });
      }
      const text = hooks.plainText();
      // ssh/x509 signers print only their own stderr, then git says "failed to write commit object".
      const signing = /failed to write commit object/.test(text) && (await this.#signingRequested(args));
      throw gitFailure(args, r.exitCode, text, { stdout, ...(signing ? { code: 'SIGNING_FAILED' as const } : {}) });
    }
    return this.#commitResult(hooks.ran());
  }

  /** Whether a commit-producing command signs: `-S`/`--gpg-sign` on the command line, else `commit.gpgSign`. */
  async #signingRequested(args: readonly string[]): Promise<boolean> {
    if (args.some((a) => a === '-S' || a.startsWith('--gpg-sign'))) return true;
    if (args.includes('--no-gpg-sign')) return false;
    const v = await this.config('commit.gpgsign').catch(() => null);
    return v !== null && /^(true|yes|on|1)$/i.test(v.trim());
  }

  async #commitResult(hooks: { name: string; output: string }[]): Promise<CommitResult> {
    const line = (await this.#text(['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ');
    const oid = line[0]!;
    const parent = line[1];
    const stat = await this.#git(
      parent ? ['diff-tree', '-r', '-z', '--numstat', '--no-renames', parent, oid] : ['diff-tree', '-r', '-z', '--numstat', '--root', '--no-commit-id', oid],
    );
    let files = 0;
    let additions = 0;
    let deletions = 0;
    for (const rec of splitNul(utf8(stat.stdout))) {
      const m = /^(-|\d+)\t(-|\d+)\t/.exec(rec);
      if (!m) continue;
      files++;
      if (m[1] !== '-') additions += Number(m[1]);
      if (m[2] !== '-') deletions += Number(m[2]);
    }
    const headText = ((await this.#readState(this.#d.gitFs, 'HEAD')) ?? '').trim();
    return {
      oid,
      branch: headText.startsWith('ref: ') ? shortRefName(headText.slice(5)) : null,
      summary: { files, additions, deletions },
      hooks,
    };
  }

  // --- branches and tags ---------------------------------------------------------------------------------------------

  async branches(o: { includeRemote?: boolean } = {}): Promise<BranchInfo[]> {
    // The worktree list (folders gone, the main one) runs next to for-each-ref, and only when there are worktrees.
    const [out, remotes, worktrees] = await Promise.all([
      this.#git(['for-each-ref', `--format=${FOR_EACH_REF_FORMAT}`, 'refs/heads', ...(o.includeRemote ? ['refs/remotes'] : [])]),
      this.#remoteNames(),
      this.#hasOtherWorktrees().then((any) => (any ? this.worktrees() : [])),
    ]);
    const list = parseForEachRef(out.stdout, remotes);
    const byBranch = new Map(worktrees.filter((w) => w.branch).map((w) => [w.branch, w]));
    return list.map((b) => {
      const w = b.worktreePath ? byBranch.get(b.name) : undefined;
      return w && (w.missing || w.isMain) ? { ...b, ...(w.missing ? { worktreeMissing: true } : {}), ...(w.isMain ? { worktreeMain: true } : {}) } : b;
    });
  }

  /** `git worktree list --porcelain -z`: the main worktree first, then the linked ones. */
  async worktrees(): Promise<WorktreeInfo[]> {
    return parseWorktreeList((await this.#git(['worktree', 'list', '--porcelain', '-z'])).stdout);
  }

  async #remoteNames(): Promise<string[]> {
    return splitLines(await this.#text(['remote']));
  }

  async tags(): Promise<TagInfo[]> {
    return parseTags((await this.#git(['for-each-ref', `--format=${TAG_FORMAT}`, 'refs/tags'])).stdout);
  }

  async #refExists(ref: string): Promise<boolean> {
    const r = await this.#git(['show-ref', '--verify', '--quiet', '--', ref], { okExit: [0, 1, 128] });
    return r.exitCode === 0;
  }

  async #validateBranchName(name: string): Promise<void> {
    const problem = branchNameProblem(name);
    if (problem) throw new GitEditError('INVALID_REF', problem, { details: { name } });
    const r = await this.#raw(['check-ref-format', `refs/heads/${name}`]);
    if (r.exitCode !== 0) throw new GitEditError('INVALID_REF', `"${name}" is not a valid branch name.`, { details: { name } });
  }

  async createBranch(name: string, start?: Rev): Promise<void> {
    return this.#write(async () => {
      await this.#validateBranchName(name);
      if (start !== undefined) assertSafeRev(start);
      if (await this.#refExists(`refs/heads/${name}`))
        throw new GitEditError('BRANCH_EXISTS', `A branch named "${name}" already exists.`, { details: { name } });
      const r = await this.#raw(['branch', '--end-of-options', name, ...(start !== undefined ? [start] : [])]);
      if (r.exitCode === 0) return;
      const clash = /cannot lock ref '[^']*': '(refs\/heads\/[^']*)' exists; cannot create/.exec(r.stderr);
      if (clash) {
        throw new GitEditError('INVALID_REF', `"${name}" cannot be created because the branch "${shortRefName(clash[1]!)}" exists.`, {
          details: { name, conflictsWith: shortRefName(clash[1]!) },
        });
      }
      if (/cannot lock ref '[^']*': Unable to create '[^']*\.lock': (?:Invalid argument|No such file or directory)/.test(r.stderr)) {
        throw new GitEditError('INVALID_REF', `"${name}" cannot be stored as a branch name on this computer's file system.`, { details: { name } });
      }
      throw gitFailure(['branch'], r.exitCode, r.stderr);
    });
  }

  async deleteBranch(name: string, o: DeleteBranchOptions = {}): Promise<void> {
    return this.#write(async () => {
      if (branchNameProblem(name)) throw new GitEditError('INVALID_REF', `"${name}" is not a valid branch name.`);
      const head = ((await this.#readState(this.#d.gitFs, 'HEAD')) ?? '').trim();
      if (head === `ref: refs/heads/${name}`)
        throw new GitEditError('INVALID_ARGUMENT', 'You cannot delete the branch you are on. Switch to another branch first.', { details: { name } });
      if (!(await this.#refExists(`refs/heads/${name}`))) throw new GitEditError('INVALID_REF', `There is no branch named "${name}".`, { details: { name } });
      // Every check comes before anything is removed: an unmerged branch keeps its folder and the files in it.
      if (!o.force && !(await this.#isMerged(name, o.withUpstream === true))) {
        throw new GitEditError('CONFLICT', `"${name}" has commits that are not merged anywhere. Delete it anyway to lose them.`, {
          details: { name, reason: 'unmerged' },
        });
      }
      const w = (await this.#hasOtherWorktrees()) ? (await this.worktrees()).find((x) => x.branch === name) : undefined;
      if (w && !samePath(w.path, this.location.root)) await this.#releaseFromWorktree(name, w, o);
      // Merged as checked above (git's own rule, or with `withUpstream` every other branch): `-D` skips git's check
      // against the upstream that is about to be deleted.
      const r = await this.#raw(['branch', o.force || o.withUpstream ? '-D' : '-d', '--end-of-options', name], o.signal ? { signal: o.signal } : {});
      if (r.exitCode === 0) return;
      if (/not fully merged/i.test(r.stderr)) {
        throw new GitEditError('CONFLICT', `"${name}" has commits that are not merged anywhere. Delete it anyway to lose them.`, {
          details: { name, reason: 'unmerged' },
        });
      }
      throw gitFailure(['branch'], r.exitCode, r.stderr);
    });
  }

  /**
   * Whether deleting `name` loses no commits. git's rule for `branch -d`: merged into its upstream, else into `HEAD`.
   * `withUpstream` (the upstream is deleted too): its tip must be on another branch, local or remote-tracking, or `HEAD`.
   */
  async #isMerged(name: string, withUpstream: boolean): Promise<boolean> {
    const tip = (await this.#text(['rev-parse', '--verify', '--end-of-options', `refs/heads/${name}^{commit}`])).trim();
    // `%(upstream)` is empty without one; a gone upstream fails `--is-ancestor` like git's own fallback to HEAD.
    const upstreamRef = (await this.#text(['for-each-ref', '--format=%(upstream)', `refs/heads/${name}`])).trim();
    const ancestorOf = async (ref: string) => (await this.#git(['merge-base', '--is-ancestor', tip, ref], { okExit: [0, 1, 128] })).exitCode === 0;
    if (!withUpstream) return upstreamRef && (await this.#refExists(upstreamRef)) ? ancestorOf(upstreamRef) : ancestorOf('HEAD');
    if (await ancestorOf('HEAD')) return true;
    const out = await this.#text(['for-each-ref', '--contains', tip, '--format=%(refname)%00%(symref)', 'refs/heads', 'refs/remotes']);
    return splitLines(out).some((line) => {
      const [ref, symref] = line.split('\0');
      return !symref && ref !== `refs/heads/${name}` && ref !== upstreamRef;
    });
  }

  /** Linked worktrees exist, or this is one (then the main worktree can hold branches too). Reads the git dir only. */
  async #hasOtherWorktrees(): Promise<boolean> {
    if (this.location.gitDir !== this.location.commonDir) return true;
    return (await this.#d.commonFs.readDir('worktrees').catch(() => [])).length > 0;
  }

  /**
   * Frees a branch another worktree has checked out so it can be deleted: a folder that is gone is forgotten (only
   * that one: `worktree remove` of a missing folder); an existing one is removed with `removeWorktree` (`git worktree
   * remove`, `forceWorktree` also when it has uncommitted or untracked files). Never the main worktree.
   */
  async #releaseFromWorktree(name: string, w: WorktreeInfo, o: DeleteBranchOptions): Promise<void> {
    const sig = o.signal ? { signal: o.signal } : {};
    if (w.missing && !w.isMain) {
      await this.#git(['worktree', 'remove', '--', w.path], sig);
      return;
    }
    const inUse = (message: string, extra: Record<string, unknown> = {}) =>
      new GitEditError('BRANCH_IN_WORKTREE', message, { details: { branch: name, worktreePath: w.path, ...extra } });
    if (w.isMain) throw inUse(`${name} is open in the repository's main folder, ${w.path}. Open another branch there to delete it.`, { main: true });
    if (!o.removeWorktree) throw inUse(`${name} is open in ${w.path}. Remove that folder to delete it.`);
    if (w.locked) {
      throw new GitEditError('CONFLICT', `The folder ${w.path} is locked by git. Unlock it with "git worktree unlock" first.`, {
        details: { path: w.path, reason: 'locked' },
      });
    }
    const r = await this.#raw(['worktree', 'remove', ...(o.forceWorktree ? ['--force'] : []), '--', w.path], sig);
    if (r.exitCode === 0) return;
    if (/contains modified or untracked files/i.test(r.stderr)) {
      throw new GitEditError('CONFLICT', `The folder ${w.path} has changes that are not committed. Removing it anyway loses them.`, {
        details: { path: w.path, reason: 'dirty' },
      });
    }
    throw gitFailure(['worktree'], r.exitCode, r.stderr);
  }

  /** `git worktree prune`: forgets worktrees whose folders are gone (locked ones stay), releasing their branches. */
  async pruneWorktrees(): Promise<void> {
    return this.#write(async () => {
      await this.#git(['worktree', 'prune']);
    });
  }

  async checkout(target: string, o: { localChanges: LocalChangesPolicy; signal?: AbortSignal }): Promise<CheckoutResult> {
    assertSafeRev(target, 'branch');
    return this.#write(async () => {
      await this.#assertNoOperation('switch branches');
      const remotes = await this.#remoteNames();
      let switchArgs: string[];
      let branch = target;
      let createdFrom: string | undefined;
      if (await this.#refExists(`refs/heads/${target}`)) {
        switchArgs = ['switch', '--no-guess', '--end-of-options', target];
      } else if (await this.#refExists(`refs/remotes/${target}`)) {
        const remote = remoteOfRef(`refs/remotes/${target}`, remotes) ?? '';
        branch = target.slice(remote.length + 1);
        if (await this.#refExists(`refs/heads/${branch}`)) switchArgs = ['switch', '--no-guess', '--end-of-options', branch];
        else {
          await this.#validateBranchName(branch);
          switchArgs = ['switch', '--no-guess', '-c', branch, '--track', `refs/remotes/${target}`];
          createdFrom = target;
        }
      } else {
        const oid = await this.#resolveRev(target);
        switchArgs = ['switch', '--detach', oid];
      }

      let stash: { oid: Oid; message: string } | undefined;
      if (o.localChanges !== 'carry') {
        const st = await this.status();
        const dirty = st.some((e) => e.kind === 'unmerged' || (e.kind === 'tracked' && (e.index !== 'unmodified' || e.worktree !== 'unmodified')));
        if (dirty && o.localChanges === 'fail') throw new GitEditError('DIRTY_WORKTREE', 'You have uncommitted changes. Commit them or set them aside first.');
        // `stash` sets new files aside too (the stash includes untracked files), so "open the branch clean" holds when
        // the only changes are new pages.
        if (dirty || (o.localChanges === 'stash' && st.some((e) => e.kind === 'untracked'))) {
          const current = ((await this.#readState(this.#d.gitFs, 'HEAD')) ?? '').trim();
          const from = current.startsWith('ref: ') ? shortRefName(current.slice(5)) : 'detached HEAD';
          const entry = await this.#stashPushCore(`Changes set aside on ${from} before switching to ${branch}`, true);
          if (entry) stash = { oid: entry.oid, message: entry.message };
        }
      }
      try {
        await this.#git(switchArgs, o.signal ? { signal: o.signal } : {});
      } catch (e) {
        if (stash) {
          const restored = await this.#stashApplyCore(stash.oid).then(
            // applied: the changes are back (a leftover stash entry is harmless)
            () =>
              this.#stashDropCore(stash.oid).then(
                () => true,
                () => true,
              ),
            // Back in the files with the index not updated (B13): the entry stays as a copy only, under another name.
            (err: unknown) => isGitEditError(err) && err.details?.['reason'] === STAGING_NOT_RECORDED && err.details['copy'] !== undefined,
          );
          // The switch failed and the changes could not be put back: say where they are (never silently "gone").
          if (!restored) {
            const err = isGitEditError(e) ? e : gitFailure(switchArgs, -1, String(e));
            throw new GitEditError(err.code, `${err.message} Your local changes were set aside as "${stash.message}" and are kept there.`, {
              retryable: err.retryable,
              details: { ...err.details, stash },
              cause: e,
            });
          }
        }
        throw e;
      }
      const oid = (await this.#headOid()) ?? '';
      return { branch, oid, ...(stash ? { stash } : {}), ...(createdFrom ? { createdFrom } : {}) };
    });
  }

  // --- remotes -------------------------------------------------------------------------------------------------------

  async remotes(): Promise<{ name: string; fetchUrl: string; pushUrl: string }[]> {
    return parseRemoteVerbose((await this.#git(['remote', '-v'])).stdout);
  }

  /** The fetch URL of a remote with `insteadOf` rules applied (`git ls-remote --get-url`). */
  async remoteUrl(remote?: string): Promise<string | null> {
    const name = remote ?? (await this.#defaultRemote());
    if (!name) return null;
    assertSafeRev(name, 'remote');
    return (await this.#text(['ls-remote', '--get-url', name])).trim() || null;
  }

  async #defaultRemote(explicit?: string): Promise<string | null> {
    const remotes = await this.#remoteNames();
    if (explicit !== undefined) {
      if (!remotes.includes(explicit)) throw new GitEditError('INVALID_ARGUMENT', `There is no remote named "${explicit}".`, { details: { remote: explicit } });
      return explicit;
    }
    const snap = await this.snapshot();
    if (snap.upstream?.remote && remotes.includes(snap.upstream.remote)) return snap.upstream.remote;
    if (remotes.includes('origin')) return 'origin';
    return remotes[0] ?? null;
  }

  #progress(o: RemoteOp): (t: string) => void {
    let buf = '';
    return (t: string) => {
      buf += t;
      const parts = buf.split(/[\r\n]/);
      buf = parts.pop() ?? '';
      for (const line of parts) {
        if (!line.trim()) continue;
        const p = parseProgressLine(line);
        try {
          if (p) o.onProgress?.({ phase: p.phase, ...(p.percent !== undefined ? { percent: p.percent } : {}), message: p.message });
          else o.onProgress?.({ phase: 'message', message: line.trim() });
        } catch {
          // listener errors never break git
        }
      }
    };
  }

  async fetch(o: RemoteOp & { prune?: boolean } = {}): Promise<FetchResult> {
    return this.#networkOp(async () => {
      const remote = await this.#defaultRemote(o.remote);
      if (!remote) throw noRemote('fetch from');
      const porcelain = this.#d.features.fetchPorcelain;
      const before = porcelain ? null : await this.#refMap();
      const args = ['fetch', '--progress', ...(porcelain ? ['--porcelain'] : []), ...(o.prune ? ['--prune'] : []), '--end-of-options', remote];
      const r = await this.#git(args, { onStderr: this.#progress(o), ...(o.signal ? { signal: o.signal } : {}) });
      const updatedRefs = porcelain
        ? parseFetchPorcelain(r.stdout)
            .filter((x) => x.flag !== '=')
            .map(({ ref, from, to }) => ({ ref, from, to }))
        : diffRefSnapshots(before!, await this.#refMap());
      return { remote, updatedRefs, fetchedAt: Date.now() };
    });
  }

  async #refMap(): Promise<Map<string, string>> {
    const out = await this.#text(['for-each-ref', '--format=%(refname) %(objectname)']);
    return new Map(splitLines(out).map((l) => [l.slice(0, l.lastIndexOf(' ')), l.slice(l.lastIndexOf(' ') + 1)] as [string, string]));
  }

  async pull(o: RemoteOp & { strategy: 'merge' | 'rebase' | 'ff-only'; override?: boolean }): Promise<PullResult> {
    return this.#write(() =>
      this.#networkOp(async () => {
        await this.#assertNoOperation('pull');
        const snap = await this.snapshot();
        if (!snap.head.branch) throw new GitEditError('INVALID_REF', 'You are not on a branch. Switch to a branch before pulling.');
        if (!snap.upstream && o.remote === undefined) {
          if ((await this.#remoteNames()).length === 0) throw noRemote('pull from');
          throw new GitEditError('NO_UPSTREAM', 'This branch has no upstream branch to pull from.');
        }
        // Q-18: the user's git config (pull.rebase / pull.ff) wins; the requested strategy is the default when unset.
        // `override`: the user chose a strategy for this one pull (pull.ff=only on a branch that diverged), which the
        // flags apply over their settings: `--ff` lets a merge commit through pull.ff=only.
        const userStrategy = o.override ? null : (await this.identity()).pullStrategy;
        const strategy = userStrategy ?? o.strategy;
        const flags = userStrategy
          ? []
          : strategy === 'rebase'
            ? ['--rebase']
            : strategy === 'ff-only'
              ? ['--ff-only']
              : ['--no-rebase', ...(o.override ? ['--ff'] : [])];
        // git refuses to rebase with uncommitted changes ("cannot pull with rebase: You have unstaged changes"), even
        // when there is nothing to pull, and to merge with a page staged or edited where the pull changes it ("Your
        // local changes … would be overwritten by merge"): set them aside and put them back afterwards, for every
        // strategy (`--autostash` is merge.autoStash for a merge or fast-forward; a merge that stops at conflicts keeps
        // them in `MERGE_AUTOSTASH` until it is committed or aborted).
        flags.push('--autostash');
        const target = o.remote !== undefined && o.remote !== snap.upstream?.remote ? [await this.#defaultRemote(o.remote), snap.head.branch] : [];
        const before = snap.head.oid;
        // The stash entries before the pull: the one an autostash that could not be put back leaves is the new one.
        const stashesBefore = new Set((await this.stashes()).map((s) => s.oid));
        // What is staged, as a tree (git pulls with no file unmerged): putting set-aside changes back loses it.
        const staged = before ? await this.#indexTree() : null;
        const deletedNew = staged ? await this.#stagedNewDeleted() : [];
        const r = await this.#raw(['pull', '--progress', '--no-edit', ...flags, ...(target.length ? ['--end-of-options', ...(target as string[])] : [])], {
          env: { GIT_EDITOR: 'true' },
          onStderr: this.#progress(o),
          ...(o.signal ? { signal: o.signal } : {}),
        });
        const head = (await this.#headOid()) ?? '';
        if (r.exitCode !== 0) {
          const op = await this.operation();
          if (op && (op.kind === 'merge' || op.kind === 'rebase')) {
            // The merge or rebase this pull left behind is GitEdit's own (FR-GIT-14): not "started outside GitEdit.md".
            this.#d.markers.set(this.location.gitDir, { kind: op.kind, id: operationId(op), oursLabel: op.oursLabel, theirsLabel: op.theirsLabel });
            return { strategy, outcome: 'conflicts', head, conflicts: await this.conflicts() };
          }
          throw gitFailure(['pull'], r.exitCode, r.stderr, { stdout: utf8(r.stdout) });
        }
        // git refuses to pull with unmerged files, so any there now come from putting the set-aside changes back
        // (`--autostash`, or the user's rebase.autoStash / merge.autoStash): git exits 0 ("Applying autostash resulted
        // in conflicts. Your changes are safe in the stash.") and leaves conflict markers in the files.
        const unmerged = this.#stashConflictsLeft(await this.conflicts());
        if (unmerged.length > 0 || /Applying autostash resulted in conflicts/i.test(r.stderr)) {
          // git stores it as `autostash` (`stash store -m autostash`, not translated); an entry another tool pushed
          // meanwhile is not it.
          const kept = (await this.stashes()).find((s) => !stashesBefore.has(s.oid) && s.message === AUTOSTASH_MESSAGE);
          // The kept entry's index is what was staged, should the tree not have been written.
          const stagedTree = staged ?? (kept ? `${kept.oid}^2` : null);
          const moved = before && stagedTree ? await this.#restoreStaging(stagedTree, before, unmerged, deletedNew) : new Map<string, string>();
          if (staged) await this.#deleteAgain(deletedNew, staged, moved);
          const copies = kept ? await this.#keepMineNextTo(unmerged) : [];
          return {
            strategy,
            outcome: 'autostash-conflicts',
            head,
            conflicts: unmerged,
            ...(kept ? { autostash: { oid: kept.oid, message: kept.message } } : {}),
            ...(copies.length > 0 ? { copies } : {}),
          };
        }
        if (before && staged) await this.#deleteAgain(deletedNew, staged, await this.#restoreStaging(staged, before, [], deletedNew));
        if (head === before) return { strategy, outcome: 'up-to-date', head };
        const parents = (await this.#text(['rev-list', '--parents', '-n', '1', head])).trim().split(' ').slice(1);
        if (parents.length > 1 && parents[0] === before) return { strategy, outcome: 'merged', head };
        const ff = before ? (await this.#raw(['merge-base', '--is-ancestor', before, head])).exitCode === 0 : true;
        return { strategy, outcome: ff ? 'fast-forward' : 'rebased', head };
      }),
    );
  }

  /**
   * The new files staged and then deleted on disk (`AD`; GitEdit deletes pages to the trash and leaves the index alone),
   * in git's spelling: `stash` keeps a file that is only in the index in its working-tree commit, so putting the changes
   * back writes it to disk again ({@link #deleteAgain}).
   */
  async #stagedNewDeleted(): Promise<string[]> {
    const [added, missing] = await Promise.all([
      this.#text(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A', '-z', 'HEAD', '--']),
      this.#text(['ls-files', '--deleted', '-z']),
    ]);
    const gone = new Set(splitNul(missing));
    return splitNul(added).filter((p) => gone.has(p));
  }

  /**
   * After set-aside changes went back (FR-GIT-03): the files of {@link #stagedNewDeleted} that git wrote to disk again
   * with their staged content (`staged`, the index's tree before) are deleted again; their index entries stay, so the
   * staging is as the user left it. One with other content on disk now is left alone. `moved`: the ones git moved with
   * their folder, and where to ({@link #restoreStaging}).
   */
  async #deleteAgain(paths: readonly string[], staged: string, moved: ReadonlyMap<string, string>): Promise<void> {
    if (paths.length === 0) return;
    const at = (p: string) => moved.get(p) ?? p;
    const stats = await this.#d.worktreeFs.statMany(paths.map((p) => nfc(at(p)) as RelPath));
    const back = paths.filter((_, i) => stats[i]?.kind === 'file');
    if (back.length === 0) return;
    const [want, got] = await Promise.all([this.#blobsIn(staged, back), this.#hashObjects(back.map(at))]);
    for (const [i, p] of back.entries()) if (got[i] === want.get(p)) await this.#d.worktreeFs.remove(nfc(at(p)) as RelPath);
  }

  /** The index as a tree (`write-tree`), or null when git cannot write one (a file is unmerged). */
  async #indexTree(): Promise<string | null> {
    try {
      return (await this.#text(['write-tree'])).trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * After a pull that set the uncommitted changes aside and put them back (`--autostash`, or the user's
   * rebase.autoStash / merge.autoStash), the staging is put back as the user left it (FR-GIT-01, FR-GIT-03, D-36):
   * `stash apply` keeps it only for new files. When the changes go back cleanly it unstages all the others; when one
   * overlaps it skips that step, and every file it merged cleanly is left staged as on disk, so the commit form would
   * commit only those, and edits made after staging with them. `staged` is the index's tree before the pull, `before`
   * the commit HEAD was at then.
   *
   * The staging is merged onto the pulled commits as git's apply merged the set-aside changes ({@link #mergeStaged}),
   * so each staged change is staged where git put it: on the pulled version of the page, at its new path when the pull
   * moved the page or its folder (a staged move too: GitEdit stages its moves, FR-TREE-05), and a new page where its
   * folder went (merge.directoryRenames). A file the user had not staged is unstaged. Where the staged change does not
   * apply to the pulled version, the pulled version is staged (at the user's new path for a page they moved), so the
   * change stays unstaged. The files git's apply left conflicted stay as they are.
   *
   * Returns the ones of `newFiles` (staged new files, git's spelling) the merge moved with their folder, and where to.
   */
  async #restoreStaging(staged: string, before: Oid, unmerged: readonly ConflictEntry[], newFiles: readonly string[] = []): Promise<Map<string, string>> {
    const conflicted = new Set(unmerged.map((c) => nfc(c.path)));
    const merged = await this.#mergeStaged(before, staged);
    const differ = splitNul(await this.#text(['diff', '--cached', '--name-only', '--no-renames', '-z', merged.tree, '--']));
    const clean = differ.filter((p) => !conflicted.has(nfc(p)) && !merged.conflicts.has(nfc(p)));
    if (clean.length > 0) {
      await this.#git(['restore', '--staged', `--source=${merged.tree}`, '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: pathspecStdin(clean) });
    }
    // The pulled version (the merge's "ours" stage) where the page is on disk; nothing where it is not (a path the
    // merge made up for a file/folder conflict).
    const failed = [...merged.conflicts.values()].filter((c) => !conflicted.has(nfc(c.path)));
    const onDisk = await this.#d.worktreeFs.statMany(failed.map((c) => nfc(c.path) as RelPath));
    const put = failed.filter((c, i) => c.ours && onDisk[i]?.kind === 'file');
    const drop = failed.filter((c) => !put.includes(c));
    if (put.length > 0)
      await this.#git(['update-index', '-z', '--index-info'], { stdin: put.map((c) => `${c.ours!.mode} ${c.ours!.oid}\t${c.path}\0`).join('') });
    if (drop.length > 0) await this.#git(['update-index', '-z', '--force-remove', '--stdin'], { stdin: drop.map((c) => `${c.path}\0`).join('') });
    const moved = new Map<string, string>();
    const gone = newFiles.filter((p) => !conflicted.has(nfc(p)));
    if (gone.length === 0) return moved;
    const [want, kept] = await Promise.all([this.#blobsIn(staged, gone), this.#blobsIn(merged.tree, gone)]);
    // Where the merge put a new file it moved: a new path with the same content (with its name when there are several).
    const added = (await this.#treeChanges('HEAD', merged.tree, ['--no-renames', '--diff-filter=A'])).filter(
      (c) => c.b && !conflicted.has(nfc(c.path)) && !merged.conflicts.has(nfc(c.path)),
    );
    const name = (p: string) => p.slice(p.lastIndexOf('/') + 1);
    for (const p of gone) {
      if (kept.has(p) || !want.has(p)) continue;
      const same = added.filter((c) => c.b!.oid === want.get(p) && ![...moved.values()].includes(c.path));
      const to = same.find((c) => name(c.path) === name(p)) ?? same[0];
      if (to) moved.set(p, to.path);
    }
    return moved;
  }

  /**
   * The staging merged onto the pulled commits as `stash apply` merges the set-aside changes (FR-GIT-01, FR-GIT-03):
   * merge-ort with the commit HEAD was at before the pull as the base, HEAD as ours and the staged tree as theirs
   * (`merge-tree --write-tree`), so the user's git config decides as for the apply (merge.renames, diff.renames,
   * merge.directoryRenames, merge.renameLimit) and the renames pair as git paired them: merge-ort looks for the pull's
   * moves only among the pages the user changed. Both sides become commits on `before` (`commit-tree`, never on a
   * branch), so `before` is their merge base also after a rebase (git 2.39 has no `--merge-base`).
   *
   * Returns the merged tree and its conflicts, each with the path as git spells it and the "ours" stage (the pulled
   * version) if there is one.
   */
  async #mergeStaged(before: Oid, staged: string): Promise<{ tree: string; conflicts: Map<string, { path: string; ours?: TreeBlob }> }> {
    const conflicts = new Map<string, { path: string; ours?: TreeBlob }>();
    const [head, base] = splitLines(await this.#text(['rev-parse', 'HEAD^{tree}', `${before}^{tree}`])).map((l) => l.trim());
    // Nothing pulled: the staging goes back as it was.
    if (head === base) return { tree: staged, conflicts };
    const env = { GIT_AUTHOR_NAME: 'GitEdit', GIT_AUTHOR_EMAIL: 'gitedit@localhost', GIT_COMMITTER_NAME: 'GitEdit', GIT_COMMITTER_EMAIL: 'gitedit@localhost' };
    const commit = async (tree: string) =>
      (await this.#text(['commit-tree', '--no-gpg-sign', '-p', before, '-m', 'GitEdit staging', `${tree}^{tree}`], { env })).trim();
    const [ours, theirs] = await Promise.all([commit('HEAD'), commit(staged)]);
    const r = await this.#git(['merge-tree', '--write-tree', '-z', '--no-messages', ours, theirs], { okExit: [0, 1] });
    // <tree> NUL, then one `<mode> <oid> <stage>\t<path>` NUL per conflicted stage.
    const [tree, ...stages] = splitNul(utf8(r.stdout));
    for (const rec of stages) {
      const m = /^(\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(rec);
      if (!m) continue;
      const c = conflicts.get(nfc(m[4]!)) ?? { path: m[4]! };
      conflicts.set(nfc(m[4]!), m[3] === '2' ? { ...c, ours: { mode: m[1]!, oid: m[2]! } } : c);
    }
    return { tree: tree!.trim(), conflicts };
  }

  /** `diff-tree -r` from tree `a` to tree `b`: each change in git's spelling of the paths, with both sides' blobs. */
  async #treeChanges(a: string, b: string, flags: readonly string[]): Promise<TreeChange[]> {
    const f = splitNul(await this.#text(['diff-tree', '-r', '-z', ...flags, a, b]));
    const out: TreeChange[] = [];
    for (let i = 0; i < f.length;) {
      // :oldmode newmode oldoid newoid status[score]
      const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(f[i]!);
      const two = m?.[5] === 'R' || m?.[5] === 'C';
      if (m && f[i + 1] !== undefined && (!two || f[i + 2] !== undefined)) {
        const blob = (mode: string, oid: string) => (/^0+$/.test(mode) ? undefined : { mode, oid });
        out.push({ status: m[5]!, path: f[i + (two ? 2 : 1)]!, ...(two ? { from: f[i + 1]! } : {}), a: blob(m[1]!, m[3]!), b: blob(m[2]!, m[4]!) });
      }
      i += two ? 3 : 2;
    }
    return out;
  }

  /**
   * After set-aside changes went back with conflicts (`--autostash`): a file both sides changed that git could not
   * combine (an image or another binary file; git writes markers into the ones it merges as text) is left with the
   * pulled version, and the user's is only in the stash entry, which no screen shows. The user's version is written next
   * to it as `name (mine).ext` (`name (mine 2).ext`, … when that name is taken), so marking the conflict resolved or
   * committing keeps it (FR-GIT-03). Returns those files and their copies.
   *
   * The user's version is the conflict's "theirs" stage (`stash apply` merges the stash in as theirs), with the filters
   * of the file's path applied: when the pull moved the file, the stash has it at its old path only.
   */
  async #keepMineNextTo(unmerged: readonly ConflictEntry[]): Promise<{ path: RelPath; copy: RelPath }[]> {
    const out: { path: RelPath; copy: RelPath }[] = [];
    for (const c of unmerged) {
      // A side that deleted the file leaves the other side's version on disk: nothing is lost.
      if (!c.ours || !c.theirs || c.ours.oid === c.theirs.oid) continue;
      const [raw] = await this.#spell([c.path]);
      const disk = await this.#raw(['hash-object', '--', raw!]);
      if (disk.exitCode !== 0 || utf8(disk.stdout).trim() !== c.ours.oid) continue;
      const bytes = (await this.#git(['cat-file', '--filters', `--path=${raw!}`, c.theirs.oid])).stdout;
      const slash = c.path.lastIndexOf('/');
      const dot = c.path.lastIndexOf('.');
      const [stem, ext] = dot > slash + 1 ? [c.path.slice(0, dot), c.path.slice(dot)] : [c.path, ''];
      let copy = `${stem} (mine)${ext}` as RelPath;
      for (let n = 2; (await this.#d.worktreeFs.stat(copy)) !== null; n++) copy = `${stem} (mine ${n})${ext}` as RelPath;
      await this.#d.worktreeFs.writeFile(copy, bytes, { mkdirp: true });
      out.push({ path: c.path, copy });
    }
    return out;
  }

  async push(o: RemoteOp & { setUpstream?: boolean; forceWithLease?: boolean; branch?: string } = {}): Promise<PushResult> {
    return this.#networkOp(async () => {
      const snap = await this.snapshot();
      const branch = o.branch ?? snap.head.branch;
      if (!branch) throw new GitEditError('INVALID_REF', 'You are not on a branch. Switch to a branch before pushing.');
      if (branchNameProblem(branch) || !(await this.#refExists(`refs/heads/${branch}`)))
        throw new GitEditError('INVALID_REF', `There is no branch named "${branch}".`);
      const upstream =
        o.branch === undefined || o.branch === snap.head.branch ? snap.upstream : ((await this.branches()).find((b) => b.name === branch)?.upstream ?? null);
      const remote = await this.#defaultRemote(o.remote ?? upstream?.remote ?? undefined);
      if (!remote) throw noRemote('push to');
      // A branch goes to the branch of its own name, as git's `push.default=simple` insists: one that tracks another
      // name (`docs/fix` made from `origin/main`) must never land on that branch. It is published under its own name
      // instead, and tracks that from now on.
      const sameName = upstream !== null && upstream.remote === remote && upstream.name === `${remote}/${branch}`;
      const setUpstream = o.setUpstream === true || (upstream !== null && !sameName);
      const dest = `refs/heads/${branch}`;
      const args = [
        'push',
        '--porcelain',
        '--progress',
        ...(setUpstream ? ['--set-upstream'] : []),
        // --force-if-includes: the lease only holds when the remote tip was integrated locally (a background fetch alone is not enough).
        ...(o.forceWithLease ? ['--force-with-lease', '--force-if-includes'] : []),
        '--end-of-options',
        remote,
        `refs/heads/${branch}:${dest}`,
      ];
      const { r, stderr, ref, remoteMessages } = await this.#runPush(args, dest, o);
      if (!ref) {
        if (r.exitCode !== 0) throw gitFailure(args, r.exitCode, stderr);
        return { remote, ref: dest, outcome: 'up-to-date', remoteMessages };
      }
      if (ref.flag === '!') throw pushRejected(args, r.exitCode, stderr, ref, remoteMessages, dest);
      const outcome: PushResult['outcome'] = ref.flag === '=' ? 'up-to-date' : ref.flag === '*' ? 'created' : 'pushed';
      return { remote, ref: dest, outcome, remoteMessages };
    });
  }

  async deleteRemoteBranch(trackingName: string, o: Omit<RemoteOp, 'remote'> = {}): Promise<DeleteRemoteBranchResult> {
    return this.#networkOp(async () => {
      const remotes = await this.#remoteNames();
      const tracking = `refs/remotes/${trackingName}`;
      const found = remoteOfRef(tracking, remotes);
      const remote = found !== undefined && remotes.includes(found) ? found : undefined;
      const branch = remote ? trackingName.slice(remote.length + 1) : '';
      if (!remote || !branch || branch === 'HEAD' || branchNameProblem(branch) || !(await this.#refExists(tracking)))
        throw new GitEditError('INVALID_REF', `There is no remote branch named "${trackingName}".`, { details: { name: trackingName } });
      if ((await this.#remoteDefaultBranch(remote, o.signal)) === branch) {
        throw new GitEditError('INVALID_ARGUMENT', `${branch} is the main branch of ${remote}. It cannot be deleted from here.`, {
          details: { name: trackingName, remote, reason: 'default-branch' },
        });
      }
      const dest = `refs/heads/${branch}`;
      const args = ['push', '--porcelain', '--progress', '--end-of-options', remote, `:${dest}`];
      const { r, stderr, ref, remoteMessages } = await this.#runPush(args, dest, o);
      // Deleted on the remote already: the remote warns ("deleting a non-existent ref"), or git refuses before sending
      // anything ("unable to delete 'x': remote ref does not exist").
      const gone = /remote ref does not exist|deleting a non-existent ref/i.test(`${stderr}\n${ref?.reason ?? ''}`);
      if (!gone) {
        if (ref?.flag === '!') throw pushRejected(args, r.exitCode, stderr, ref, remoteMessages, dest);
        if (r.exitCode !== 0) throw gitFailure(args, r.exitCode, stderr);
      }
      // A successful push drops the remote-tracking ref itself; a branch that was already gone leaves it stale.
      if (await this.#refExists(tracking)) await this.#git(['update-ref', '-d', '--', tracking]);
      return { remote, ref: dest, outcome: gone ? 'already-gone' : 'deleted', remoteMessages };
    });
  }

  /**
   * The remote's default branch (`main`): `refs/remotes/<remote>/HEAD` when the clone recorded it, else the remote's own
   * `HEAD` (`ls-remote --symref`; repositories whose remote was added and fetched have no `<remote>/HEAD`). `null`
   * when neither says.
   */
  async #remoteDefaultBranch(remote: string, signal?: AbortSignal): Promise<string | null> {
    const prefix = `refs/remotes/${remote}/`;
    const local = await this.#git(['symbolic-ref', '-q', `${prefix}HEAD`], { okExit: [0, 1, 128] });
    const ref = utf8(local.stdout).trim();
    if (local.exitCode === 0 && ref.startsWith(prefix)) return ref.slice(prefix.length);
    const r = await this.#raw(['ls-remote', '--symref', '--end-of-options', remote, 'HEAD'], signal ? { signal } : {});
    const m = r.exitCode === 0 ? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(utf8(r.stdout)) : null;
    return m ? m[1]! : null;
  }

  /**
   * Runs a `push --porcelain --progress` command with the pre-push hook traced (`HOOK_FAILED`) and progress streamed;
   * returns the status line of `dest` and the remote's messages (GitHub's "Create a pull request" URL).
   */
  async #runPush(args: readonly string[], dest: string, o: RemoteOp) {
    // trace2 events name the pre-push hook (HOOK_FAILED); they are filtered out of progress and messages.
    let hooks = new HookTracker();
    const progress = this.#progress(o);
    const strip = stripTrace2();
    const r = await this.#raw(args, {
      env: { GIT_TRACE2_EVENT: '2' },
      onStderr: (t) => {
        hooks.feed(t);
        const text = strip(t);
        if (text) progress(text);
      },
      onRetry: () => {
        hooks = new HookTracker();
      },
      ...(o.signal ? { signal: o.signal } : {}),
    });
    hooks.end();
    const stderr = withoutTrace2(r.stderr);
    const parsed = parsePushPorcelain(r.stdout);
    const remoteMessages = splitLines(stderr.replace(/\r/g, '\n'))
      .filter((l) => l.startsWith('remote: ') && !parseProgressLine(l))
      .map((l) => l.slice(8).trimEnd())
      .filter((l) => l.trim() !== '');
    const failedHook = r.exitCode !== 0 ? hooks.failedHook() : null;
    if (failedHook) {
      throw new GitEditError('HOOK_FAILED', `The ${failedHook.name} hook stopped the push.`, {
        details: { hook: failedHook.name, output: failedHook.output.slice(-4096), exitCode: r.exitCode },
      });
    }
    return { r, stderr, ref: parsed.refs.find((x) => x.to === dest) ?? parsed.refs[0], remoteMessages };
  }

  // --- stash ---------------------------------------------------------------------------------------------------------

  async stashPush(message: string, o: { includeUntracked?: boolean } = {}): Promise<StashEntry | null> {
    return this.#write(async () => {
      await this.#assertNoOperation('set changes aside');
      return this.#stashPushCore(message, o.includeUntracked ?? false);
    });
  }

  async #stashPushCore(message: string, includeUntracked: boolean): Promise<StashEntry | null> {
    const tagged = `${GITEDIT_STASH_TAG} ${message.replace(/[\r\n]+/g, ' ').trim()} [${randomTag()}]`;
    const args = ['stash', 'push', ...(includeUntracked ? ['--include-untracked'] : []), `--message=${tagged}`];
    const stored = async () => (await this.stashes()).find((s) => s.message === tagged);
    // Its "could not write index" comes only from the index refresh it starts with: nothing is set aside yet. git stores
    // the entry before it removes the new files and resets the working tree, which takes index.lock again: a lock
    // failure after that never runs it again (that would set what is left aside as a second entry; FR-GIT-12).
    const r = await this.#raw(args, {
      lockHeld: this.#stashIndexLockHeld,
      briefLock: stashIndexRefreshFailed,
      unchanged: async () => (await stored()) === undefined,
    });
    if (/No local changes to save/i.test(utf8(r.stdout) + r.stderr)) return null;
    const entry = await stored();
    if (r.exitCode !== 0) {
      if (!entry) throw gitFailure(args, r.exitCode, r.stderr, { stdout: utf8(r.stdout).slice(0, 4096) });
      // The changes are set aside: finish what `stash push` left undone (both steps can safely run again). When that
      // fails too (a file open in another app, a lock that stays), nothing may stay half moved.
      try {
        // Only the new files the entry saved: one created since git's own `clean` is in no entry, and with none saved
        // there is nothing to clean (a `clean` with no pathspec would remove every new file). (`clean` has no
        // --pathspec-from-file: keep each command line short enough for Windows.)
        const saved = includeUntracked ? await this.#stashedUntracked(entry.oid) : [];
        if (saved.length > 0) for (const g of chunkArgs(saved.map(literalPathspec))) await this.#git(['clean', '--force', '--quiet', '--', ...g]);
        await this.#git(['reset', '--hard', '--quiet', '--no-recurse-submodules']);
      } catch (e) {
        throw await this.#undoStashPush(entry, e);
      }
    }
    if (!entry) throw new GitEditError('GIT_FAILED', 'git stashed the changes but the stash entry could not be found.', { details: { message: tagged } });
    return entry;
  }

  /**
   * Undoes a `stash push` that stored `entry` but could not finish (FR-GIT-04, FR-GIT-12): writes back what its `clean`
   * and `reset --hard` already moved (the new files, and the tracked files a reset that stopped at a file another app
   * holds open had put back to HEAD), checks that the working tree and the index are as the entry saved them and drops
   * it, then returns `failure`, so the switch or merge fails with nothing moved. When any of that fails, the error it
   * returns says where the changes are (`details.stash`).
   */
  async #undoStashPush(entry: StashEntry, failure: unknown): Promise<unknown> {
    try {
      const untracked = await this.#stashedUntracked(entry.oid);
      const present = async () => (untracked.length > 0 ? await this.#d.worktreeFs.statMany(untracked.map(nfc)) : []);
      const left = await present();
      const gone = untracked.filter((_, i) => !left[i]);
      if (gone.length > 0) await this.#checkoutFrom(`${entry.oid}^3`, gone);
      // A new file that is in HEAD too (a new page saved under the old name of a page GitEdit renamed): git saved it as a
      // tracked change as well, and the reset wrote HEAD's copy over it, under HEAD's spelling (FAQ.md for faq.md on a
      // case-insensitive volume). One changed since stays.
      const kept = untracked.filter((_, i) => left[i]);
      const atHead = await this.#spellingsIn(`${entry.oid}^1`, kept);
      const atHeadUntracked = new Set(await this.#untrackedAsIn(`${entry.oid}^1`, [...new Set(atHead.values())]));
      const overwritten = kept.filter((p) => atHeadUntracked.has(atHead.get(p)!));
      if (overwritten.length > 0) await this.#checkoutFrom(`${entry.oid}^3`, overwritten, { force: true });
      // The tracked files the reset put back to HEAD; one another app saved since the entry was made stays as it is. A
      // submodule's own changes are never in the entry (`stash push --no-recurse-submodules`), nor ever moved.
      const fields = splitNul(await this.#text(['diff', '--name-status', '--no-renames', '--ignore-submodules=dirty', '-z', entry.oid, '--']));
      const notAtHead = new Set(splitNul(await this.#text(['diff', '--name-only', '--no-renames', '--ignore-submodules=dirty', '-z', `${entry.oid}^1`, '--'])));
      const reverted: { status: string; path: string }[] = [];
      for (let i = 0; i + 1 < fields.length; i += 2) if (!notAtHead.has(fields[i + 1]!)) reverted.push({ status: fields[i]!, path: fields[i + 1]! });
      const back = reverted.filter((c) => c.status !== 'A').map((c) => c.path);
      if (back.length > 0) await this.#checkoutFrom(entry.oid, back, { force: true });
      // `A`: the entry saved it as deleted and the reset brought it back.
      for (const c of reverted) if (c.status === 'A') await this.#d.worktreeFs.remove(nfc(c.path));
      // HEAD's files that were not in the working tree when the entry was made (it holds every one that was, even one
      // without an index entry) and whose deletion is staged, such as the old name of a page GitEdit renamed or moved:
      // one the reset wrote back from HEAD has no index entry, so neither diff above sees it. One changed since stays.
      const absent = splitNul(await this.#text(['diff', '--name-only', '--no-renames', '-z', '--diff-filter=D', `${entry.oid}^1`, entry.oid, '--']));
      if (absent.length > 0) for (const p of await this.#untrackedAsIn(`${entry.oid}^1`, absent)) await this.#d.worktreeFs.remove(nfc(p));
      // Such a file is in the entry's tree without an index entry, which a diff against the entry reports as deleted: it
      // is compared with the new file the entry saved instead.
      const twice = await this.#savedTwice(entry.oid, untracked);
      const [twiceSaved, twiceInEntry] = [twice.map((t) => t.path), new Set(twice.map((t) => t.as))];
      const unequal = splitNul(await this.#text(['diff', '--name-only', '--no-renames', '--ignore-submodules=dirty', '-z', entry.oid, '--']));
      const same =
        (await present()).every(Boolean) &&
        unequal.every((p) => twiceInEntry.has(p)) &&
        (await this.#untrackedAsIn(`${entry.oid}^3`, twiceSaved)).length === twice.length &&
        (await this.#raw(['diff', '--cached', '--quiet', `${entry.oid}^2`, '--'])).exitCode === 0;
      if (same) {
        await this.#stashDropCore(entry.oid).catch(() => {});
        return failure;
      }
    } catch {
      // say where the changes are
    }
    const err = isGitEditError(failure) ? failure : gitFailure(['stash'], -1, String(failure));
    return new GitEditError(err.code, `${err.message} Your local changes were set aside as "${entry.message}" and are kept there.`, {
      retryable: err.retryable,
      details: { ...err.details, stash: { oid: entry.oid, message: entry.message } },
      cause: failure,
    });
  }

  /** Of `paths`, the files without an index entry (ignored ones too) whose content, as `git add` would store it, is their blob in `rev`. */
  async #untrackedAsIn(rev: string, paths: readonly string[]): Promise<string[]> {
    // (No pathspec would mean every file.)
    if (paths.length === 0) return [];
    const loose: string[] = [];
    for (const g of chunkArgs(paths.map(literalPathspec))) loose.push(...splitNul(await this.#text(['ls-files', '-z', '-o', '--', ...g])));
    if (loose.length === 0) return [];
    const blobs = await this.#blobsIn(rev, loose);
    const files = loose.filter((p) => blobs.has(p));
    const oids = await this.#hashObjects(files);
    return files.filter((p, i) => oids[i] === blobs.get(p));
  }

  /**
   * Of `paths`, new files the stash entry `oid` set aside that exist again, the ones git also saved as a tracked change
   * with the same content (FR-GIT-04): in the entry's base commit and without an index entry when it was made, such as a
   * new page saved under the old name of a page renamed in GitEdit. The entry's reset wrote the base's file back; while
   * that file is tracked as in the base and unchanged, applying the entry's tracked changes puts the new file's content
   * there. Each comes with its spelling in the base and the index (`as`; see {@link #savedTwice}).
   */
  async #savedAsTrackedToo(oid: Oid, paths: readonly string[]): Promise<SavedTwice[]> {
    const twice = await this.#savedTwice(oid, paths);
    const spellings = twice.map((t) => t.as);
    const base = await this.#blobsIn(`${oid}^1`, spellings);
    const candidates = twice.filter((t) => base.has(t.as));
    if (candidates.length === 0) return [];
    const index = new Map<string, string>();
    for (const g of chunkArgs(candidates.map((t) => literalPathspec(t.as)))) {
      for (const rec of splitNul(await this.#text(['ls-files', '-z', '--stage', '--', ...g]))) {
        const m = /^10(?:0644|0755) ([0-9a-f]+) 0\t(.*)$/s.exec(rec);
        if (m) index.set(m[2]!, m[1]!);
      }
    }
    const tracked = candidates.filter((t) => index.get(t.as) === base.get(t.as));
    const oids = await this.#hashObjects(tracked.map((t) => t.as));
    return tracked.filter((t, i) => oids[i] === base.get(t.as));
  }

  /**
   * Of `paths`, the new files the stash entry `oid` saved (its third parent) that its working-tree commit holds with the
   * same content too: files in HEAD without an index entry when it was made (git's `update-index --add` stores them).
   * `as` is the commit's spelling: on a case-insensitive volume it is HEAD's (FAQ.md for a new page saved as faq.md).
   */
  async #savedTwice(oid: Oid, paths: readonly string[]): Promise<SavedTwice[]> {
    const saved = await this.#blobsIn(`${oid}^3`, paths);
    const spelled = await this.#spellingsIn(oid, [...saved.keys()]);
    const inEntry = await this.#blobsIn(oid, [...spelled.values()]);
    return paths.filter((p) => saved.has(p) && inEntry.get(spelled.get(p)!) === saved.get(p)).map((p) => ({ path: p, as: spelled.get(p)! }));
  }

  /**
   * The spelling the tree of `rev` has for each of `paths`: in a case-insensitive repository (`core.ignorecase`, which
   * git sets on such volumes), a path the tree holds only in another letter case (FAQ.md for faq.md) maps to that
   * spelling; every other path maps to itself.
   */
  async #spellingsIn(rev: string, paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map(paths.map((p) => [p, p] as const));
    if (paths.length === 0) return out;
    const exact = await this.#blobsIn(rev, paths);
    const fold = (p: string) => nfc(p).toLowerCase();
    const missing = new Map(paths.filter((p) => !exact.has(p)).map((p) => [fold(p), p] as const));
    if (missing.size === 0 || !/^(?:true|yes|on|1)$/i.test((await this.config('core.ignorecase')) ?? '')) return out;
    for (const rec of splitNul(await this.#text(['ls-tree', '-r', '-z', '--name-only', '--full-tree', '--end-of-options', rev]))) {
      const p = missing.get(fold(rec));
      if (p !== undefined) out.set(p, rec);
    }
    return out;
  }

  /**
   * Gives new files that a stash entry saved under another letter case than HEAD's (faq.md for FAQ.md) their own
   * spelling back once the entry is applied: the merge of its tracked changes wrote them under HEAD's. A file the index
   * tracks under that spelling stays as it is.
   */
  async #respell(saved: readonly SavedTwice[]): Promise<void> {
    const other = saved.filter((t) => t.as !== t.path);
    if (other.length === 0) return;
    const tracked = new Set(splitNul(await this.#text(['ls-files', '-z', '-c', '--', ...other.map((t) => literalPathspec(t.as))])));
    // Only the spelling is left to restore: the content is back either way.
    for (const t of other) if (!tracked.has(t.as)) await this.#d.worktreeFs.rename(nfc(t.as), nfc(t.path)).catch(() => {});
  }

  /** The blob of each of `paths` that is a regular file in the tree of `rev`, by path as git spells it. */
  async #blobsIn(rev: string, paths: readonly string[]): Promise<Map<string, string>> {
    const blobs = new Map<string, string>();
    if (paths.length === 0) return blobs;
    for (const g of chunkArgs(paths.map(literalPathspec))) {
      for (const rec of splitNul(await this.#text(['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', rev, '--', ...g]))) {
        const m = /^10(?:0644|0755) blob ([0-9a-f]+)\t(.*)$/s.exec(rec);
        if (m) blobs.set(m[2]!, m[1]!);
      }
    }
    return blobs;
  }

  /** The blob id each of the working tree files `paths` would get from `git add` (git's filters applied), in order. */
  async #hashObjects(paths: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    if (paths.length === 0) return out;
    for (const g of chunkArgs(paths)) out.push(...splitLines(await this.#text(['hash-object', '--', ...g])));
    return out;
  }

  /** The new files a stash entry set aside (its third parent, git's spelling); none without one. */
  async #stashedUntracked(oid: Oid): Promise<string[]> {
    if ((await this.#raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${oid}^3`])).exitCode !== 0) return [];
    return splitNul(utf8((await this.#git(['ls-tree', '-r', '-z', '--name-only', '--end-of-options', `${oid}^3`])).stdout));
  }

  /**
   * Writes `paths` back from the tree of `rev` with git's filters applied, through a temporary index: the repository's
   * index is never touched, so this works while another tool holds `index.lock`. Existing files are overwritten only
   * with `force`.
   */
  async #checkoutFrom(rev: string, paths: readonly string[], o: { force?: boolean } = {}): Promise<void> {
    const name = `gitedit-undo-${randomTag()}.index`;
    const env = { GIT_INDEX_FILE: `${this.location.gitDir}/${name}` };
    try {
      await this.#git(['read-tree', '--end-of-options', rev], { env });
      await this.#git(['checkout-index', ...(o.force ? ['--force'] : []), '-z', '--stdin'], { env, stdin: paths.map((p) => `${p}\0`).join('') });
    } finally {
      await this.#d.gitFs.remove(name).catch(() => {});
    }
  }

  /**
   * Runs `stash apply` (`args`) on a private copy of the index, then writes the index entries it changed into the
   * repository's index in one `update-index --index-info` (B13, FR-GIT-12). git's own `stash apply` takes `index.lock`
   * several times (its refresh, its merge, putting the staging back); when another tool's `git status` held it after
   * the merge, git stopped with every change staged, and running it again took that staging as the user's. On the copy
   * no other tool can hold git's lock, and the one write at the end either happens whole (retried while a lock is
   * held, like every write) or not at all. The entries are written back after a failure too (conflicts, a file git
   * could not restore), so the index always matches what git did to the working tree. `touched` are the files the
   * entry changes (NFC). When the write fails, the changes are back in the files but the index does not know them:
   * it rejects with `details.reason` `staging-not-recorded` and `details.conflicts`, the files git left with both
   * versions (see `#keptAsCopy`).
   */
  async #onIndexCopy(args: readonly string[], touched: ReadonlySet<string>): Promise<GitExecResult> {
    const name = `gitedit-apply-${randomTag()}.index`;
    const env = { GIT_INDEX_FILE: `${this.location.gitDir}/${name}` };
    try {
      const original = await this.#d.gitFs.readFile('index').catch((e: unknown) => {
        if (isGitEditError(e, 'NOT_FOUND')) return null; // no index yet: git starts from an empty one, as on the real one
        throw e;
      });
      if (original) await this.#d.gitFs.writeFile(name, original);
      const before = await this.#indexEntries(env);
      // The copy is newer than the real index, so git would trust the file times of an edit saved in the same moment as
      // the real index's last write (its racy-timestamp check) and its merge could overwrite it. The entries of the files
      // the stash changes lose their file times on the copy (same mode and blob), so git compares those by content, with
      // the conversions the index implies (line endings). Missing files keep theirs (a sparse checkout's skipped files).
      const named = [...before.entries()]
        .filter(([, e]) => e.length === 1 && e[0]!.endsWith(' 0'))
        .map(([path, e]) => ({ path, entry: e[0]!, rel: nfc(utf8(fromByteString(path))) }))
        .filter((x) => touched.has(x.rel));
      const exists = named.length > 0 ? await this.#d.worktreeFs.statMany(named.map((x) => x.rel as RelPath)) : [];
      const smudge = named.filter((_, i) => exists[i]).map((x) => `${x.entry}\t${x.path}\0`);
      if (smudge.length > 0) await this.#git(['update-index', '-z', '--index-info'], { env, stdin: fromByteString(smudge.join('')) });
      // No lock of the repository's index is involved, so nothing here is a held lock to wait for: never run again.
      const r = await this.#raw(args, { env, retryLocks: false });
      const after = await this.#indexEntries(env);
      // Paths are byte strings (one char per byte): git's names need not be UTF-8 on Linux.
      let info = '';
      const conflicts: string[] = [];
      for (const path of new Set([...before.keys(), ...after.keys()])) {
        const [was, now] = [before.get(path) ?? [], after.get(path) ?? []];
        if (was.join('\0') === now.join('\0')) continue;
        const nullOid = '0'.repeat([...now, ...was][0]!.split(' ')[1]!.length);
        // A path that is gone, or that gets conflict stages, is removed first (mode 0); a stage 0 entry replaces every stage.
        const unmerged = now.some((e) => !e.endsWith(' 0'));
        if (unmerged) conflicts.push(nfc(utf8(fromByteString(path))));
        if (now.length === 0 || unmerged) info += `0 ${nullOid}\t${path}\0`;
        for (const e of now) info += `${e}\t${path}\0`;
      }
      if (info !== '') {
        try {
          await this.#git(['update-index', '-z', '--index-info'], { stdin: fromByteString(info) });
        } catch (e) {
          const err = isGitEditError(e) ? e : gitFailure(['update-index'], -1, String(e));
          throw new GitEditError(err.code, err.message, {
            retryable: false,
            details: { ...err.details, reason: STAGING_NOT_RECORDED, conflicts },
            cause: e,
          });
        }
        // Their file times, which --index-info leaves empty, so `status` need not read the files again (optional).
        await this.#raw(['update-index', '-q', '--refresh'], { retryLocks: false }).catch(() => {});
      }
      return r;
    } finally {
      await this.#d.gitFs.remove(name).catch(() => {});
    }
  }

  /**
   * After `#onIndexCopy` could not record the put-back changes in the index (`staging-not-recorded`): the changes are
   * back in the files, so the entry `oid` stays only as a copy, under a name that no flow puts back again (a branch's
   * set-aside changes are found by name). Returns the error to reject with; any other error as it is.
   */
  async #keptAsCopy(oid: Oid, failure: unknown): Promise<unknown> {
    if (!isGitEditError(failure) || failure.details?.['reason'] !== STAGING_NOT_RECORDED) return failure;
    const conflicts = (failure.details['conflicts'] as string[] | undefined) ?? [];
    let copy: { oid: Oid; message: string } | undefined;
    try {
      if ((await this.stashes()).some((s) => s.oid === oid)) {
        // git keeps one name per entry commit (storing it again changes nothing): the copy is the same entry, with the
        // same trees and parents, as a commit of its own. Stored before the old one goes, so it is always listed.
        const message = `${GITEDIT_STASH_TAG} Copy of changes that are back in your files [${randomTag()}]`;
        const parents = splitLines(await this.#text(['rev-list', '--parents', '-n', '1', oid]))
          .join(' ')
          .split(' ')
          .slice(1);
        const env = {
          GIT_AUTHOR_NAME: 'GitEdit',
          GIT_AUTHOR_EMAIL: 'gitedit@localhost',
          GIT_COMMITTER_NAME: 'GitEdit',
          GIT_COMMITTER_EMAIL: 'gitedit@localhost',
        };
        const args = ['commit-tree', '--no-gpg-sign', ...parents.flatMap((p) => ['-p', p]), '-m', message, `${oid}^{tree}`];
        const copied = (await this.#text(args, { env })).trim();
        await this.#git(['stash', 'store', `--message=${message}`, copied]);
        // Only once the old name is gone is the work "back" for the callers: a branch's set-aside changes are found by name.
        await this.#stashDropCore(oid);
        copy = { oid: copied, message };
      }
    } catch {
      // the entry stays under its old name
    }
    const both =
      conflicts.length > 0
        ? ` ${fileList(conflicts as RelPath[])} ${conflicts.length === 1 ? 'has' : 'have'} both versions in it, marked with <<<<<<<: keep what you want.`
        : '';
    return new GitEditError(
      failure.code,
      `The set-aside changes are back in your files, but ${failure.code === 'LOCKED' ? 'another app kept git busy, so ' : ''}git could not record which of them were staged.${both}${copy ? ` A copy stays in the stash "${copy.message}".` : ''}`,
      { retryable: false, details: { ...failure.details, oid, ...(copy ? { copy } : {}) }, cause: failure },
    );
  }

  /** The entries of the index `env` names, as `mode oid stage` per path, the path as a byte string (see {@link toByteString}). */
  async #indexEntries(env: Readonly<Record<string, string>>): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const rec of toByteString((await this.#git(['ls-files', '--stage', '-z'], { env })).stdout).split('\0')) {
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const path = rec.slice(tab + 1);
      out.set(path, [...(out.get(path) ?? []), rec.slice(0, tab)]);
    }
    return out;
  }

  async stashes(): Promise<StashEntry[]> {
    const r = await this.#git(['stash', 'list', `--format=${STASH_FORMAT}`], { okExit: [0, 128] });
    return r.exitCode === 0 ? parseStashList(r.stdout) : [];
  }

  /** Applies the stash with this oid (index restored when possible). Conflicts reject `MERGE_CONFLICT`; the stash stays. */
  async stashApply(oid: Oid): Promise<void> {
    return this.#write(() => this.#stashApplyCore(oid));
  }

  async #stashApplyCore(oid: Oid): Promise<void> {
    if (!isOid(oid)) throw new GitEditError('INVALID_ARGUMENT', 'Stashes are referenced by their full commit id.');
    const status = await this.status();
    // git applies nothing while a file is unmerged ("cannot apply a stash in the middle of a merge"), also with no merge
    // in progress (an earlier overlap not sorted out yet).
    const unmerged = status.filter((e) => e.kind === 'unmerged').map((e) => e.path);
    if (unmerged.length > 0) {
      throw new GitEditError(
        'MERGE_CONFLICT',
        `${fileList(unmerged)} still ${unmerged.length === 1 ? 'has' : 'have'} conflicts. Sort them out and mark them resolved first; the set-aside changes are kept.`,
        { details: { oid, paths: unmerged, reason: 'overlap' } },
      );
    }
    // git applies the tracked changes first and only then fails on untracked files that already exist, leaving a
    // half-applied stash behind: check those files up front so nothing is touched.
    const untracked = await this.#stashedUntracked(oid);
    let alsoTracked: SavedTwice[] = [];
    if (untracked.length > 0) {
      const stats = await this.#d.worktreeFs.statMany(untracked.map(nfc));
      const existing = untracked.filter((_, i) => stats[i]);
      alsoTracked = existing.length > 0 ? await this.#savedAsTrackedToo(oid, existing) : [];
      const blocking = existing.filter((p) => !alsoTracked.some((t) => t.path === p)).map(nfc);
      if (blocking.length > 0) {
        throw new GitEditError(
          'DIRTY_WORKTREE',
          'New files that were set aside exist again in the working tree. Move or delete them first; the set-aside changes are kept.',
          {
            details: { oid, paths: blocking },
          },
        );
      }
    }
    const { overwritten, staged, touched } = await this.#editedWhereStashChanges(oid, status);
    const refuseOverwrite = (overwritten: readonly RelPath[]): never => {
      throw new GitEditError(
        'DIRTY_WORKTREE',
        `${fileList(overwritten)} ${overwritten.length === 1 ? 'has' : 'have'} changes that are not committed, which putting the set-aside changes back would overwrite. Commit or discard them first; the set-aside changes are kept.`,
        { details: { oid, paths: overwritten } },
      );
    };
    if (overwritten.length > 0) refuseOverwrite(overwritten);
    // Such a file the merge of the tracked changes already wrote with the new file's content, so git's restore of the new
    // files (last, never overwriting) fails on it alone: the stash is applied.
    const restoredAnyway = async (res: GitExecResult): Promise<boolean> => {
      if (alsoTracked.length === 0) return false;
      const lines = splitLines(withoutTrace2(res.stderr)).map((l) => l.replace(/\r$/, ''));
      // git names each file as the entry saved it (faq.md), the merge wrote it under HEAD's spelling (FAQ.md).
      const allowed = new Set(alsoTracked.map((t) => nfc(t.path)));
      const exists = / already exists, no checkout$/;
      const restoreFailed = /^error: could not restore untracked files from stash$/;
      if (!lines.some((l) => restoreFailed.test(l))) return false;
      for (const l of lines) {
        if (exists.test(l) ? !allowed.has(nfc(l.replace(exists, ''))) : /^(?:error|fatal):/.test(l) && !restoreFailed.test(l)) return false;
      }
      const saved = alsoTracked.map((t) => t.path);
      const want = await this.#blobsIn(`${oid}^3`, saved);
      const got = await this.#hashObjects(alsoTracked.map((t) => t.as));
      return alsoTracked.every((t, i) => got[i] === want.get(t.path));
    };
    // The staging goes back (`--index`) only when no file the stash changes is staged now: git resets the index to HEAD
    // before its merge then, which refuses such a file ("would be overwritten") after the reset unstaged everything and
    // before it restored the stash's new files. Without it the changes come back unstaged, the staging now kept.
    const index = staged.length === 0;
    const apply = (args: readonly string[]) => this.#onIndexCopy(args, touched).catch(async (e: unknown) => Promise.reject(await this.#keptAsCopy(oid, e)));
    const r = await apply(['stash', 'apply', ...(index ? ['--index'] : []), oid]);
    if (r.exitCode === 0 || (await restoredAnyway(r))) return this.#respell(alsoTracked);
    let res = r;
    if (index && /Conflicts in index|--index/i.test(r.stderr) && !/CONFLICT \(/.test(utf8(r.stdout) + r.stderr)) {
      res = await apply(['stash', 'apply', oid]);
      if (res.exitCode === 0 || (await restoredAnyway(res))) return this.#respell(alsoTracked);
    }
    const text = utf8(res.stdout) + res.stderr;
    if (/CONFLICT \(/.test(text)) {
      // As after a pull's overlap: the user's version of a file git could not combine (an image) is written next to it,
      // so it is not only in the stash entry (FR-GIT-03).
      const unmerged = this.#stashConflictsLeft(await this.conflicts());
      const copies = await this.#keepMineNextTo(unmerged).catch(() => []);
      throw new GitEditError('MERGE_CONFLICT', 'Putting the changes back caused conflicts. The set-aside changes are kept.', {
        details: { oid, ...(copies.length > 0 ? { copies } : {}) },
      });
    }
    // git found an edit `status` had taken for unchanged by its file time (see #onIndexCopy): refused before its merge.
    const refused = /would be overwritten by merge:\r?\n((?:\t.*\r?\n)+)/.exec(res.stderr);
    if (refused) refuseOverwrite(splitLines(refused[1]!).map((l) => nfc(l.replace(/^\t|\r$/g, '')) as RelPath));
    throw gitFailure(['stash'], res.exitCode, res.stderr, { stdout: utf8(res.stdout) });
  }

  /**
   * The files with uncommitted edits that applying the stash `oid` would overwrite (FR-GIT-04), from `status`: a tracked
   * file the stash changes (as set aside or as staged then) whose working-tree copy differs from the index, and a new
   * file where the stash has one. git refuses those in its merge ("would be overwritten"), but only after it reset the
   * index (when it puts the staging back) and restored the stash's new files: a half-applied stash. Staged changes of
   * such a file are no obstacle (`staged`: the stash is then applied without its staging); they are merged, or conflict
   * as an overlap.
   */
  async #editedWhereStashChanges(
    oid: Oid,
    status: readonly StatusEntry[],
  ): Promise<{ overwritten: RelPath[]; staged: RelPath[]; touched: ReadonlySet<string> }> {
    const touched = new Set<string>();
    // The paths the stash has a file at (added or changed; not the ones it deleted).
    const present = new Set<string>();
    for (const to of [oid, `${oid}^2`]) {
      const f = splitNul(await this.#text(['diff', '--name-status', '--no-renames', '--no-ext-diff', '-z', `${oid}^1`, to, '--']));
      for (let i = 0; i + 1 < f.length; i += 2) {
        const p = nfc(f[i + 1]!);
        touched.add(p);
        if (f[i] !== 'D') present.add(p);
      }
    }
    return {
      overwritten: status
        .filter(
          (e) => (e.kind === 'tracked' && e.worktree !== 'unmodified' && touched.has(nfc(e.path))) || (e.kind === 'untracked' && present.has(nfc(e.path))),
        )
        .map((e) => e.path),
      staged: status
        .filter((e) => e.kind === 'tracked' && e.index !== 'unmodified' && [e.path, e.origPath].some((p) => p !== undefined && touched.has(nfc(p))))
        .map((e) => e.path),
      touched,
    };
  }

  /** Drops the stash with this oid; its current `stash@{n}` is looked up right before dropping and verified. */
  async stashDrop(oid: Oid): Promise<void> {
    return this.#write(() => this.#stashDropCore(oid));
  }

  async #stashDropCore(oid: Oid): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const list = await this.stashes();
      const idx = list.findIndex((s) => s.oid === oid);
      if (idx < 0) throw new GitEditError('NOT_FOUND', 'The set-aside changes no longer exist.', { details: { oid } });
      const out = utf8((await this.#git(['stash', 'drop', `stash@{${idx}}`])).stdout);
      const dropped = /\(([0-9a-f]{40,64})\)/.exec(out)?.[1];
      if (dropped === undefined || dropped === oid) return;
      // The stack moved between listing and dropping (another tool stashed): put the other entry back and retry. Its
      // message is the stash commit's subject ("On main: …" / "WIP on main: …"), which is what `stash list` showed.
      const subject = (await this.#text(['show', '-s', '--format=%s', dropped]).catch(() => '')).trim();
      await this.#git(['stash', 'store', `--message=${subject || 'Stash restored by GitEdit'}`, dropped]);
    }
    throw new GitEditError('CONFLICT', 'The stash list kept changing; the set-aside changes were not removed.', { details: { oid } });
  }

  async stashPop(oid: Oid): Promise<void> {
    return this.#write(async () => {
      await this.#stashApplyCore(oid);
      await this.#stashDropCore(oid);
    });
  }

  // --- merge and conflicts -------------------------------------------------------------------------------------------

  async mergeTree(ours: Rev, theirs: Rev): Promise<MergeTreeResult> {
    const [o, t] = await Promise.all([this.#resolveRev(ours), this.#resolveRev(theirs)]);
    const [r, base, incoming] = await Promise.all([
      this.#git(['merge-tree', '--write-tree', '-z', '--messages', o, t], { okExit: [0, 1] }),
      this.mergeBase(o, t),
      this.countCommits(o, t),
    ]);
    const parsed = parseMergeTree(r.stdout);
    const byPath = new Map<string, Set<number>>();
    for (const s of parsed.stages) byPath.set(s.path, (byPath.get(s.path) ?? new Set()).add(s.stage));
    const conflictPaths = [...byPath.keys()];
    const both = new Set(conflictPaths.filter((p) => byPath.get(p)!.has(2) && byPath.get(p)!.has(3)));
    const [blobs, sizes] = await Promise.all([
      Promise.all(conflictPaths.map((p) => (both.has(p) ? this.#cat.read(`${parsed.treeOid}:${p}`).catch(() => null) : Promise.resolve(null)))),
      // The length git just wrote the markers in (seven without the attribute); unknown when git cannot say.
      this.conflictMarkerSizes([...both]).catch(() => null),
    ]);
    const conflicts = conflictPaths.map((path, i) => {
      const blob = blobs[i];
      const hunks = blob ? countConflictMarkers(blob.bytes, sizes ? (sizes.get(path) ?? DEFAULT_CONFLICT_MARKER_SIZE) : undefined) : undefined;
      return { path, kind: conflictKindFromStages(byPath.get(path)!), ...(hunks !== undefined ? { hunks } : {}) };
    });
    const conflictSet = new Set(conflictPaths);
    const changes =
      incoming === 0 ? [] : (await this.diffTrees(o, parsed.treeOid)).filter((c) => !conflictSet.has(c.path) && !(c.oldPath && conflictSet.has(c.oldPath)));
    return {
      clean: r.exitCode === 0,
      treeOid: parsed.treeOid || null,
      mergeBase: base,
      changes,
      conflicts,
      messages: parsed.messages.map((m) => m.message),
      incomingCommits: incoming,
    };
  }

  async merge(theirs: Rev, o: { message?: string; signal?: AbortSignal } = {}): Promise<MergeStartResult> {
    assertSafeRev(theirs);
    return this.#write(async () => {
      await this.#assertNoOperation('start a merge');
      let name = theirs;
      if (
        !(await this.#refExists(`refs/heads/${theirs}`)) &&
        !(await this.#refExists(`refs/remotes/${theirs}`)) &&
        !(await this.#refExists(`refs/tags/${theirs}`))
      ) {
        name = await this.#resolveRev(theirs);
      }
      const headText = ((await this.#readState(this.#d.gitFs, 'HEAD')) ?? '').trim();
      const oursLabel = headText.startsWith('ref: ') ? shortRefName(headText.slice(5)) : headText.slice(0, 7);
      // `--no-autostash`: GitEdit sets work aside itself, and the user's merge.autoStash would let `merge --quit` below
      // keep set-aside changes in the stash list instead of putting them back.
      const args = [
        'merge',
        '--no-ff',
        '--no-commit',
        '--no-autostash',
        ...(o.message !== undefined ? [`--message=${o.message}`] : []),
        '--end-of-options',
        name,
      ];
      // Before git 2.46 a merge that found index.lock held wrote MERGE_HEAD with nothing merged: forgetting it (`merge
      // --quit` leaves the index and working tree as they are) leaves the repository as it was, so the merge can run
      // again, end as LOCKED or fail with git's message, never report a merge that did not happen (FR-GIT-12).
      const forgetUnmerged = async (res: GitExecResult) => {
        if (LEGACY_MERGE_INDEX_REFRESH_FAILED.test(res.stderr)) await this.#git(['merge', '--quit']);
        return true;
      };
      const r = await this.#raw(args, {
        env: { GIT_EDITOR: 'true' },
        briefLock: (res) => MERGE_INDEX_REFRESH_FAILED.test(res.stderr),
        unchanged: forgetUnmerged,
        ...(o.signal ? { signal: o.signal } : {}),
      });
      if (r.exitCode !== 0 && LEGACY_MERGE_INDEX_REFRESH_FAILED.test(r.stderr)) {
        await forgetUnmerged(r);
        // Its "Automatic merge failed; fix conflicts" is not true: no MERGE_CONFLICT.
        throw gitFailure(args, r.exitCode, r.stderr, { code: 'GIT_FAILED' });
      }
      const out = utf8(r.stdout) + r.stderr;
      const head = (await this.#headOid()) ?? '';
      if (r.exitCode === 0 && /Already up to date/i.test(out)) return { outcome: 'up-to-date', head, conflicts: [] };
      const op = await this.operation();
      if (op?.kind === 'merge') {
        this.#d.markers.set(this.location.gitDir, { kind: 'merge', id: operationId(op), oursLabel, theirsLabel: theirs });
        const conflicts = await this.conflicts();
        return { outcome: conflicts.length > 0 ? 'conflicts' : 'merged', head, conflicts };
      }
      if (r.exitCode !== 0) throw gitFailure(args, r.exitCode, r.stderr, { stdout: utf8(r.stdout) });
      return { outcome: 'merged', head, conflicts: [] };
    });
  }

  async conflicts(): Promise<ConflictEntry[]> {
    // Read before the index: one recorded while this call runs belongs to conflicts it may not see yet.
    const recorded = this.#d.stashConflicts.get(this.location.gitDir);
    const [out, op] = await Promise.all([this.#git(['ls-files', '-u', '-z']), this.operation()]);
    const byPath = new Map<string, IndexEntry[]>();
    for (const e of parseLsFilesStage(out.stdout)) byPath.set(e.path, [...(byPath.get(e.path) ?? []), e]);
    // Every conflict is sorted out: the record is done with.
    if (byPath.size === 0 && recorded && this.#d.stashConflicts.get(this.location.gitDir) === recorded) this.#d.stashConflicts.delete(this.location.gitDir);
    let oursLabel = op?.oursLabel;
    let theirsLabel = op?.theirsLabel;
    if (!op) {
      const headText = ((await this.#readState(this.#d.gitFs, 'HEAD')) ?? '').trim();
      oursLabel = headText.startsWith('ref: ') ? shortRefName(headText.slice(5)) : headText.slice(0, 7);
      theirsLabel = 'Set-aside changes';
    }
    const stage = (es: IndexEntry[], n: number): ConflictStage | undefined => {
      const e = es.find((x) => x.stage === n);
      return e ? { oid: e.oid, mode: e.mode } : undefined;
    };
    return [...byPath.entries()].map(([path, es]) => {
      const base = stage(es, 1);
      const ours = stage(es, 2);
      const theirs = stage(es, 3);
      // Only the labels of the conflicts GitEdit's `stash apply` left are known: another tool's (`merge --squash`,
      // `checkout -m`, `apply --3way`) and an operation's have others.
      const stashed = !op && recorded?.entries.has(conflictKey({ path, ...(ours ? { ours } : {}), ...(theirs ? { theirs } : {}) }));
      return {
        path,
        kind: conflictKindFromStages(new Set(es.map((e) => e.stage))),
        ...(base ? { base } : {}),
        ...(ours ? { ours } : {}),
        ...(theirs ? { theirs } : {}),
        oursLabel: oursLabel ?? '',
        theirsLabel: theirsLabel ?? '',
        ...(stashed ? { markerLabels: STASH_MARKER_LABELS } : {}),
      };
    });
  }

  /**
   * Records the conflicts a `stash apply` of GitEdit's just left (FR-GIT-03, FR-GIT-04), so {@link conflicts} gives them
   * git's stash labels, and returns them with those labels.
   */
  #stashConflictsLeft(unmerged: readonly ConflictEntry[]): ConflictEntry[] {
    if (unmerged.length === 0) return [];
    this.#d.stashConflicts.set(this.location.gitDir, { entries: new Set(unmerged.map(conflictKey)) });
    return unmerged.map((c) => ({ ...c, markerLabels: STASH_MARKER_LABELS }));
  }

  /** Writes the resolution and stages it. `take` checks out that index stage with filters applied; a missing stage means the side deleted the file. */
  async resolveConflict(path: RelPath, r: { content: Uint8Array } | { take: 'base' | 'ours' | 'theirs' } | { delete: true }): Promise<void> {
    assertSafePath(path);
    return this.#write(async () => {
      const [raw] = await this.#spell([path]);
      const spec = literalPathspec(raw!);
      if ('content' in r) {
        // FileSystem calls take the NFC RelPath (the host FS finds NFD names itself); git calls take git's spelling.
        await this.#d.worktreeFs.writeFile(path, r.content, { mkdirp: true });
        await this.#git(['add', '--', spec]);
        return;
      }
      if ('delete' in r) {
        await this.#git(['rm', '-q', '--ignore-unmatch', '--', spec]);
        return;
      }
      const n = r.take === 'base' ? 1 : r.take === 'ours' ? 2 : 3;
      // Exact path only: a folder pathspec would match every conflict below it.
      const stages = parseLsFilesStage((await this.#git(['ls-files', '-u', '-z', '--', spec])).stdout).filter((s) => s.path === nfc(path));
      if (stages.length === 0) throw new GitEditError('NOT_FOUND', `${path} has no conflict to resolve.`, { details: { path } });
      if (!stages.some((s) => s.stage === n)) {
        await this.#git(['rm', '-q', '--ignore-unmatch', '--', spec]);
        return;
      }
      await this.#git(['checkout-index', '-f', `--stage=${n}`, '--', raw!]);
      await this.#git(['add', '--', spec]);
    });
  }

  async continueOperation(o: { message?: string; signal?: AbortSignal; onOutput?: (line: string) => void } = {}): Promise<CommitResult | null> {
    return this.#write(async () => {
      const op = await this.operation();
      if (!op) return null;
      const sig = { ...(o.signal ? { signal: o.signal } : {}), ...(o.onOutput ? { onOutput: o.onOutput } : {}) };
      const unmerged = (await this.#text(['ls-files', '-u', '-z'])) !== '';
      if (unmerged) throw new GitEditError('MERGE_CONFLICT', 'Resolve every conflict before you continue.');
      const autostash = await this.#autostash(op);
      if (op.kind === 'merge') {
        const result = await this.#commitLike(['commit', ...(o.message !== undefined ? ['-F', '-'] : ['--no-edit'])], {
          ...(o.message !== undefined ? { stdin: o.message } : {}),
          ...sig,
        });
        this.#d.markers.delete(this.location.gitDir);
        if (autostash) await this.#afterAutostash(autostash);
        return result;
      }
      if (op.kind === 'bisect') throw new GitEditError('UNSUPPORTED', 'A bisect cannot be continued from GitEdit.');
      if (op.kind === 'rebase') {
        // git does not go on while a tracked file has unstaged changes ("You must edit all merge conflicts and then
        // mark them as resolved using git add") and stays where it stopped: name the files (edited meanwhile). The words fit
        // GitEdit's own pull, which the user knows as a pull, as well as a rebase started elsewhere.
        // Submodules do not count, as in git (it checks with submodules ignored): a pull that moves a submodule leaves
        // its checkout behind, and staging that would put the old submodule commit back into the user's commit.
        const unstaged = (await this.status()).filter((e) => e.kind === 'tracked' && !e.submodule && e.worktree !== 'unmodified').map((e) => e.path);
        if (unstaged.length > 0) {
          const names = unstaged.slice(0, 3).join(', ') + (unstaged.length > 3 ? ` and ${unstaged.length - 3} more` : '');
          throw new GitEditError(
            'DIRTY_WORKTREE',
            `Files changed while git was stopped at the conflicts: ${names}. Stage them to add them to this commit, or revert them, then try again.`,
            { details: { paths: unstaged } },
          );
        }
      }
      const cmd = op.kind === 'rebase' ? 'rebase' : op.kind === 'am' ? 'am' : op.kind;
      // Where the operation stands: a failed continue that left it there was refused, not stopped at the next commit.
      const position = async (at: OperationState) => `${(await this.#headOid()) ?? ''} ${at.incoming ?? ''} ${at.step?.current ?? ''}`;
      const before = await position(op);
      try {
        await this.#commitLike([cmd, '--continue'], sig);
      } catch (e) {
        const now = isGitEditError(e, 'MERGE_CONFLICT', 'GIT_FAILED') ? await this.operation() : null;
        if (!now || (await position(now)) === before) throw e;
      }
      if (await this.operation()) return null;
      this.#d.markers.delete(this.location.gitDir);
      if (autostash) await this.#afterAutostash(autostash);
      return this.#commitResult([]);
    });
  }

  async abortOperation(): Promise<void> {
    return this.#write(async () => {
      const op = await this.operation();
      this.#d.markers.delete(this.location.gitDir);
      if (!op) return;
      const autostash = await this.#autostash(op);
      if (op.kind === 'bisect') await this.#git(['bisect', 'reset']);
      else await this.#git([op.kind === 'am' ? 'am' : op.kind, '--abort'], { env: { GIT_EDITOR: 'true' } });
      if (autostash && !(await this.operation())) await this.#afterAutostash(autostash);
    });
  }

  /**
   * The changes a merge or rebase set aside when it started (a pull's `--autostash`; FR-GIT-03), which git puts back
   * once it is finished or cancelled: the stash commit (`MERGE_AUTOSTASH`, `rebase-merge/autostash`), the index's tree
   * then (its second parent's) and the commit HEAD was at (its first parent). Read from git's own state, so a restart
   * in between loses nothing.
   */
  async #autostash(op: OperationState): Promise<{ stash: Oid; staged: string; before: Oid } | null> {
    let stash = '';
    // A merge's is a ref (in the ref tables of a reftable repository), a rebase's a file of its state.
    if (op.kind === 'merge') stash = utf8((await this.#raw(['rev-parse', '--verify', '--quiet', 'MERGE_AUTOSTASH'])).stdout).trim();
    else if (op.kind === 'rebase') {
      for (const f of ['rebase-merge/autostash', 'rebase-apply/autostash']) if (!isOid(stash)) stash = ((await this.#readState(this.#d.gitFs, f)) ?? '').trim();
    }
    if (!isOid(stash)) return null;
    const r = await this.#raw(['rev-parse', `${stash}^1`, `${stash}^2^{tree}`]);
    const [before, staged] = splitLines(utf8(r.stdout)).map((l) => l.trim());
    return r.exitCode === 0 && before && staged && isOid(before) ? { stash, staged, before } : null;
  }

  /**
   * After a merge or rebase with set-aside changes ended ({@link #autostash}): git put them back without their staging
   * (`stash apply` without `--index`), so it goes back as the user left it ({@link #restoreStaging}), as after a pull
   * that did not stop (FR-GIT-01, D-36). An overlap is handled as `pull()` does: the conflicts get git's stash labels,
   * and the user's version of a binary file both sides changed is written next to it. Changes git could not put back at
   * all (kept in the stash list, nothing unmerged) leave the index alone.
   */
  async #afterAutostash(a: { stash: Oid; staged: string; before: Oid }): Promise<void> {
    const unmerged = this.#stashConflictsLeft(await this.conflicts());
    const kept = (await this.stashes()).some((s) => s.oid === a.stash);
    if (kept && unmerged.length === 0) return;
    await this.#restoreStaging(a.staged, a.before, unmerged);
    if (kept) await this.#keepMineNextTo(unmerged);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cat.dispose();
    this.#tracker?.dispose();
    this.#changes.dispose();
    void this.#watch?.then((d) => d.dispose()).catch(() => {});
    this.#wakeLockWaiters();
    this.#d.onDispose?.();
  }

  /** Test/diagnostic hook: whether the cat-file child is running and how often it was started. */
  get catFileState(): { running: boolean; spawned: number } {
    return { running: this.#cat.running, spawned: this.#cat.spawned };
  }

  /** Waits until the write queue is empty (tests). */
  async idle(): Promise<void> {
    while (this.#queue.pending > 0 || this.#network.pending > 0) await sleep(10);
  }
}

/**
 * Whether two absolute folder paths name the same folder, for refusing to remove this worktree: `\\` and `/`, a
 * trailing separator and letter case are ignored (erring on "same" only ever refuses more).
 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * The repository has no remote at all (a folder made a repository with `git init`): `NO_UPSTREAM` with
 * `details.reason: 'no-remote'`, which no publishing can fix.
 */
/** `a.md`, `a.md and b.md`, `a.md and 2 other files`: the files a message names. */
function fileList(paths: readonly string[]): string {
  return paths.length <= 2 ? paths.join(' and ') : `${paths[0]} and ${paths.length - 1} other files`;
}

function noRemote(what: 'fetch from' | 'pull from' | 'push to'): GitEditError {
  return new GitEditError('NO_UPSTREAM', `This repository has no remote to ${what}.`, { details: { reason: 'no-remote' } });
}

/** A ref the remote refused (`!` in `push --porcelain`): `PROTECTED_BRANCH`, `NON_FAST_FORWARD` or `REMOTE_REJECTED`. */
function pushRejected(
  args: readonly string[],
  exitCode: number,
  stderr: string,
  ref: PushRefStatus,
  remoteMessages: readonly string[],
  dest: string,
): GitEditError {
  const reason = ref.reason ?? ref.summary;
  const text = `${reason}\n${remoteMessages.join('\n')}`;
  const code = /protected|GH006|GH013/i.test(text)
    ? 'PROTECTED_BRANCH'
    : /non-fast-forward|fetch first|stale info|already exists|updated since checkout/i.test(reason)
      ? 'NON_FAST_FORWARD'
      : 'REMOTE_REJECTED';
  return gitFailure(args, exitCode, stderr, { code, details: { reason, remoteMessages, ref: dest } });
}

const TRACE2_LINE = /^(?:remote: )?\{"event":/;
const TRACE2_START = '{"event":';

/**
 * Where a trace2 event starts in a line that does not start with one: output that does not end with a line break (a
 * hook's `printf`, `echo -n`, `process.stderr.write`) shares its line with the event git writes next. `-1` when there
 * is none: the rest of the line from there must be one JSON object.
 */
function gluedTrace2(line: string): number {
  for (let at = line.indexOf(TRACE2_START, 1); at > 0; at = line.indexOf(TRACE2_START, at + 1)) {
    try {
      const e: unknown = JSON.parse(line.slice(at).replace(/\r$/, ''));
      if (e !== null && typeof e === 'object' && 'event' in e) return at;
    } catch {
      // a `{"event":` in the output itself
    }
  }
  return -1;
}

/** A line without the trace2 event at its end, or `null` when it is one. */
function trace2Free(line: string): string | null {
  if (TRACE2_LINE.test(line)) return null;
  const at = gluedTrace2(line);
  return at > 0 ? line.slice(0, at) : line;
}

/** Removes `GIT_TRACE2_EVENT` JSON lines (and events glued to output without a line break) from collected stderr. */
function withoutTrace2(stderr: string): string {
  return stderr
    .split('\n')
    .map(trace2Free)
    .filter((l): l is string => l !== null)
    .join('\n');
}

/**
 * Streaming variant of {@link withoutTrace2}: returns each chunk's text minus trace2 lines. Partial lines are passed on
 * at once (progress uses `\r` updates) unless they may start a trace2 line (`{`), which waits for its newline.
 */
function stripTrace2(): (chunk: string) => string {
  let pending = '';
  return (chunk) => {
    pending += chunk;
    let out = '';
    for (let nl = pending.indexOf('\n'); nl >= 0; nl = pending.indexOf('\n')) {
      const line = pending.slice(0, nl + 1);
      pending = pending.slice(nl + 1);
      const text = trace2Free(line.slice(0, -1));
      // An event glued to output without a line break takes that output's line break with it.
      if (text !== null) out += text.length === nl ? line : text;
    }
    // A partial line that may hold the start of an event waits for its newline; up to there it is passed on at once.
    const at = pending.indexOf('{');
    if (pending !== '' && at !== 0) {
      out += at > 0 ? pending.slice(0, at) : pending;
      pending = at > 0 ? pending.slice(at) : '';
    }
    return out;
  };
}

/**
 * Counts the conflict regions git wrote into a merged file: its `<<<<<<<` lines. With `size` (the file's
 * `conflict-marker-size` as git reads it, {@link CliRepo.conflictMarkerSizes}; seven without the attribute) the lines
 * of exactly that many `<` and then a space or the line's end, as git writes them (a criss-cross merge's own conflicts
 * in the common version, two characters longer, are not regions of their own); without it every line starting with
 * seven or more.
 */
export function countConflictMarkers(bytes: Uint8Array, size?: number): number {
  const text = utf8(bytes);
  let n = 0;
  if (size === undefined) {
    for (const line of text.split('\n')) if (line.startsWith('<<<<<<<')) n++;
    return n;
  }
  if (size > text.length) return 0;
  const open = '<'.repeat(size);
  for (const line of text.split('\n')) {
    const after = line[size];
    if (line.startsWith(open) && (after === undefined || after === ' ' || after === '\r')) n++;
  }
  return n;
}

/** Branch name from a MERGE_MSG first line (`Merge branch 'main' into x`, `Merge remote-tracking branch 'origin/main'`). */
export function labelFromMergeMsg(msg: string): string | null {
  const first = msg.split('\n')[0] ?? '';
  // "Merge branch 'main' of <url>" (pull) names the remote's branch: let the caller find the remote-tracking ref.
  if (/^Merge (?:branch|tag)(?:es)? '[^']+' of /.test(first)) return null;
  const m = /^Merge (?:remote-tracking )?branch(?:es)? '([^']+)'/.exec(first) ?? /^Merge tag '([^']+)'/.exec(first);
  if (m) return m[1]!;
  const c = /^Merge commit '([0-9a-f]+)'/.exec(first);
  return c ? c[1]!.slice(0, 7) : null;
}

/**
 * Collects stderr of a commit-like command run with `GIT_TRACE2_EVENT=2`: trace2 JSON lines identify hooks
 * (`child_start` with `hook_name`, `child_exit` with `code`), every other line is user-visible output (hook output,
 * git messages) and is streamed to `onOutput`.
 */
class HookTracker {
  readonly #onOutput: ((line: string) => void) | undefined;
  #buf = '';
  #plain: string[] = [];
  #hooks: { id: number; name: string; output: string[]; code: number | null }[] = [];
  #current: { id: number; name: string; output: string[]; code: number | null } | null = null;

  constructor(onOutput?: (line: string) => void) {
    this.#onOutput = onOutput;
  }

  feed(t: string): void {
    this.#buf += t;
    const lines = this.#buf.split('\n');
    this.#buf = lines.pop() ?? '';
    for (const l of lines) this.#line(l.replace(/\r$/, ''));
  }

  end(): void {
    if (this.#buf) this.#line(this.#buf);
    this.#buf = '';
  }

  #line(l: string): void {
    // Hook output that does not end with a line break: its text first (the running hook's), then git's event.
    const glued = l.startsWith(TRACE2_START) ? -1 : gluedTrace2(l);
    if (glued > 0) {
      this.#line(l.slice(0, glued));
      this.#line(l.slice(glued));
      return;
    }
    if (l.startsWith(TRACE2_START)) {
      try {
        const e = JSON.parse(l) as { event: string; sid?: string; child_id?: number; child_class?: string; hook_name?: string; code?: number };
        if (e.sid?.includes('/')) return; // nested git processes (e.g. git called by a hook)
        if (e.event === 'child_start' && e.child_class === 'hook' && e.hook_name) {
          this.#current = { id: e.child_id ?? -1, name: e.hook_name, output: [], code: null };
          this.#hooks.push(this.#current);
        } else if (e.event === 'child_exit') {
          const h = this.#hooks.find((x) => x.id === e.child_id && x.code === null);
          if (h) {
            h.code = e.code ?? 0;
            if (this.#current === h) this.#current = null;
          }
        }
      } catch {
        // not a trace2 line after all
      }
      return;
    }
    this.#plain.push(l);
    this.#current?.output.push(l);
    try {
      this.#onOutput?.(l);
    } catch {
      // listener errors never break the commit
    }
  }

  failedHook(): { name: string; output: string } | null {
    const h = this.#hooks.toReversed().find((x) => x.code !== null && x.code !== 0);
    return h ? { name: h.name, output: h.output.join('\n') } : null;
  }

  ran(): { name: string; output: string }[] {
    return this.#hooks.map((h) => ({ name: h.name, output: h.output.join('\n') }));
  }

  plainText(): string {
    return this.#plain.join('\n');
  }
}
