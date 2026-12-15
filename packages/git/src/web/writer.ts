/**
 * The web engine's writes (D-12, D-60; the web plan's phase 3, "edit, commit and push in the browser"): staging,
 * commits, branches, fetch, pull and push on a sparse partial clone in the browser, with the CLI engine's results and
 * error codes, so the shared app cannot tell the engines apart. The parity tests run both on the same repositories
 * (`test/web-writer.test.ts`).
 *
 * How it differs from isomorphic-git's own commands, which fail or are slow on a partial clone:
 * - Commit writes only the trees on the paths that changed (`writeTreeOf`); files outside the checkout are carried
 *   over by id from the index.
 * - Push sends only what the remote lacks (`webPush`), fetch only what this repository lacks, without file contents
 *   (`webFetch`); files a pull or branch switch checks out are downloaded first, all at once, before anything changes.
 * - Switching commits (checkout, pull) touches only the files that differ between the two commits, keeps the user's
 *   uncommitted changes where they do not overlap (`carry`), and refuses before it changes anything where they do.
 * - Pull rebases (linear cherry-pick) or merges with our own three-way merge (`mergeTrees`). A conflict stops it before
 *   anything changes (`MERGE_CONFLICT`, `details.reason: 'web-conflict'`): resolving conflicts in the browser comes
 *   with the merge screens' phase.
 *
 * Not here yet: stashes (`localChanges: 'stash'` is `UNSUPPORTED`), merges of branches, `commit --only`, signing (the
 * web has no keys; `GitCapabilities.signing.providerVerified` is for a later GitHub-signed commit).
 */
import * as iso from 'isomorphic-git';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { branchNameProblem } from '../cli/refname';
import type {
  CheckoutResult,
  CommitResult,
  DeleteBranchOptions,
  DeleteRemoteBranchResult,
  FetchResult,
  LocalChangesPolicy,
  Oid,
  PullResult,
  PushResult,
  StatusEntry,
} from '../types';
import { webFetch } from './fetch';
import type { IsoGitFs } from './fs';
import { readIndexEntries, writeIndexFile, type IndexEntry, type IndexEntryToWrite } from './index-file';
import { looksBinary, mergeText, mergeTrees } from './merge';
import {
  commitsBetween,
  parentsFirst,
  diffTreeIds,
  DIR,
  flatTree,
  GITDIR,
  hasObject,
  isAncestor,
  isNotFound,
  readCommit,
  readTreeEntries,
  refOid,
  treeOf,
  writeTreeOf,
  ZERO_OID,
  type ObjectStore,
  type TreeFile,
} from './objects';
import { webPush } from './push';
import type { RemoteOptions } from './remote';
import { webStage } from './stage';

/** A git host to talk to: the `http` plugin and the headers (credentials) for this URL. */
export type WebTransport = (url: string) => Promise<Pick<RemoteOptions, 'http' | 'headers'>>;

export interface WebRepoWriterOptions {
  readonly fs: IsoGitFs;
  /** Which files are checked out (the sparse checkout); the others stay in the index only (`skip-worktree`). */
  readonly include: (path: RelPath) => boolean;
  /** The repository's status (the host's, which may keep a journal); default a full `webStatus` walk. */
  readonly status: () => Promise<StatusEntry[]>;
  /** The git host; absent, fetch, pull and push fail with `NETWORK`. */
  readonly transport?: WebTransport;
  /** Downloads blobs the partial clone lacks (online). */
  readonly fetchMissing?: (oids: readonly Oid[], signal?: AbortSignal) => Promise<void>;
  /** The author when the repository's config has no `user.name` / `user.email` (the web has no global config). */
  readonly identity?: () => Promise<{ readonly name: string; readonly email: string } | null>;
  /** The clock for commit times (tests). */
  readonly now?: () => Date;
  /** The largest pack to download or send, in bytes. */
  readonly maxPackBytes: number;
  /**
   * The working-tree files a write changed (checkout, pull, discard, restore), once per call, after it: OPFS has no
   * watcher, so the host tells the app's watches.
   */
  readonly onWorktreeChange?: (events: readonly WorktreeEvent[]) => void;
  /**
   * A working tree desktop git checked out (the local folder mode, D-61): files are written with the line endings git
   * would give them and compared with the index the way git reads them. Absent: files are the blobs as they are (the
   * web app's own repositories, which only it writes).
   */
  readonly worktreeFilters?: WorktreeFilters;
}

/**
 * The text of a `.gitattributes` file (a repository path) in the version a write checks out, or `null` where that
 * version has none: git reads attributes for a checkout from the new index first, then from the working tree.
 */
export type AttributesAt = (path: RelPath) => Promise<string | null>;

/** A working-tree file a write is about to write (`mode`: the git mode it gets) or remove (`mode: null`). */
export interface WorktreeWrite {
  readonly path: RelPath;
  readonly mode: string | null;
}

/** How files go between the repository and a working tree git checked out ({@link WebRepoWriterOptions.worktreeFilters}). */
export interface WorktreeFilters {
  /**
   * A blob as git would write it into the working tree at `path` (`core.autocrlf`, `.gitattributes`), with the
   * attributes of the version checked out (`at`).
   */
  toWorktree(path: RelPath, blob: Uint8Array, at: AttributesAt): Promise<Uint8Array>;
  /**
   * A working-tree file as git would put it into the repository (CRLF to LF where it converts). `indexHasCr`: the blob
   * the index holds for the path has a CR, which keeps `text=auto` and `core.autocrlf` from converting (git's rule).
   */
  fromWorktree(path: RelPath, file: Uint8Array, o?: { readonly indexHasCr?: boolean }): Promise<Uint8Array>;
  /**
   * Every file a write is about to create, change or remove in the working tree, before it changes anything: throw to
   * refuse the whole write (files the browser cannot write the way git would, such as Git LFS files or symlinks).
   */
  beforeWrite?(writes: readonly WorktreeWrite[], at: AttributesAt): Promise<void>;
}

/** A working-tree file a write created, changed or removed. */
export interface WorktreeEvent {
  readonly type: 'create' | 'update' | 'delete';
  readonly path: RelPath;
}

export interface WebRemoteOp {
  readonly remote?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (p: { phase: string; message: string; fraction?: number }) => void;
}

export interface WebRepoWriter {
  stage(paths: readonly RelPath[]): Promise<void>;
  unstage(paths: readonly RelPath[]): Promise<void>;
  discard(paths: readonly RelPath[]): Promise<void>;
  restore(paths: readonly RelPath[], o: { source: string; staged?: boolean }): Promise<void>;
  /** Records in the index moves already made in the working tree (`git mv` after the fact; ids kept). */
  recordMoves(moves: readonly { from: RelPath; to: RelPath }[]): Promise<void>;
  /** Whether git tracks `path` (or files under it). */
  isTracked(path: RelPath): Promise<boolean>;
  commit(o: { message: string; signoff?: boolean; amend?: boolean; only?: readonly RelPath[]; signal?: AbortSignal }): Promise<CommitResult>;
  createBranch(name: string, start?: string): Promise<void>;
  deleteBranch(name: string, o?: DeleteBranchOptions): Promise<void>;
  checkout(target: string, o: { localChanges: LocalChangesPolicy; signal?: AbortSignal }): Promise<CheckoutResult>;
  fetch(o?: WebRemoteOp & { prune?: boolean }): Promise<FetchResult>;
  pull(o: WebRemoteOp & { strategy: 'merge' | 'rebase' | 'ff-only'; override?: boolean }): Promise<PullResult>;
  push(o?: WebRemoteOp & { setUpstream?: boolean; branch?: string; forceWithLease?: boolean }): Promise<PushResult>;
  deleteRemoteBranch(trackingName: string, o?: Omit<WebRemoteOp, 'remote'>): Promise<DeleteRemoteBranchResult>;
  /**
   * How many commits of the current branch no remote has, as far as this repository knows (its remote-tracking
   * branches): the work that exists only here (the web app's "only in this browser" banner, NFR-05).
   */
  unpushed(signal?: AbortSignal): Promise<number>;
  /** Runs `fn` between this writer's writes (in its queue), so it reads the repository with no write halfway done. */
  idle<T>(fn: () => Promise<T>): Promise<T>;
}

interface Ident {
  readonly name: string;
  readonly email: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Under `prefix` (the path itself, or a file in that folder); `''` is the whole repository. */
const under = (path: string, prefix: string) => prefix === '' || path === prefix || path.startsWith(`${prefix}/`);

/** Where `s` ends without the trailing characters in `chars` (a loop: a `/[…]+$/` regex is quadratic on long runs). */
function trimmedEnd(s: string, chars: string): number {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return end;
}

/**
 * git's `--cleanup=whitespace` (what `git commit -F` does): trailing whitespace off every line, runs of empty lines
 * made one, empty lines at the start and end removed, one line break at the end.
 */
export function cleanupMessage(message: string): string {
  const lines = message
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.slice(0, trimmedEnd(l, ' \t\v\f\r')));
  const out: string[] = [];
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(l);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.length === 0 ? '' : `${out.join('\n')}\n`;
}

const TRAILER = /^[A-Za-z0-9-]+\s*:/;

/**
 * Adds `Signed-off-by: name <email>` as `git commit --signoff` does: to the message's trailer block when its last
 * paragraph is one (git's rule: all trailers, or at least a quarter with one git itself writes), else after a blank
 * line; not again when it is already the last line.
 */
export function appendSignoff(message: string, who: Ident): string {
  const sob = `Signed-off-by: ${who.name} <${who.email}>`;
  // Comment lines (and blank ones) at the end stay last; the first line always counts as the message.
  const all = message.slice(0, trimmedEnd(message, '\n')).split('\n');
  let cut = all.length;
  while (cut > 1 && (all[cut - 1] === '' || all[cut - 1]!.startsWith('#'))) cut--;
  const footer = all.slice(cut);
  const body = all.slice(0, cut).join('\n');
  const tail = footer.length > 0 ? `${footer.join('\n')}\n` : '';
  const paragraphs = body.split(/\n\n+/);
  const last = paragraphs.length > 1 ? paragraphs[paragraphs.length - 1]!.split('\n') : [];
  if (last[last.length - 1] === sob) return `${body}\n${tail}`;
  let trailers = 0;
  let others = 0;
  let recognized = false;
  for (const l of last) {
    if (/^\s/.test(l)) continue;
    if (TRAILER.test(l)) {
      trailers++;
      if (l.startsWith('Signed-off-by: ')) recognized = true;
    } else if (l.startsWith('(cherry picked from commit ')) {
      trailers++;
      recognized = true;
    } else others++;
  }
  const block = trailers > 0 && (others === 0 || (recognized && trailers * 3 >= others));
  return `${body}${block ? '\n' : '\n\n'}${sob}\n${tail}`;
}

/** Lines added and removed between two texts (Myers' diff on lines; git's `--numstat`). */
export function lineStat(a: Uint8Array, b: Uint8Array): { additions: number; deletions: number } {
  // Lines with their line breaks: a last line without one differs from the same line with one.
  const split = (x: Uint8Array) => dec.decode(x).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const x = split(a);
  const y = split(b);
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let ex = x.length;
  let ey = y.length;
  while (ex > start && ey > start && x[ex - 1] === y[ey - 1]) {
    ex--;
    ey--;
  }
  const n = ex - start;
  const m = ey - start;
  const max = n + m;
  const v = new Int32Array(2 * max + 2);
  let d = 0;
  outer: for (; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let px = k === -d || (k !== d && v[max + k - 1]! < v[max + k + 1]!) ? v[max + k + 1]! : v[max + k - 1]! + 1;
      let py = px - k;
      while (px < n && py < m && x[start + px] === y[start + py]) {
        px++;
        py++;
      }
      v[max + k] = px;
      if (px >= n && py >= m) break outer;
    }
  }
  const common = (n + m - d) / 2;
  return { additions: m - common, deletions: n - common };
}

export function createWebRepoWriter(o: WebRepoWriterOptions): WebRepoWriter {
  const { fs } = o;
  const store: ObjectStore = { fs, cache: {} };
  const base = { fs, dir: DIR, gitdir: GITDIR, cache: store.cache };
  const now = o.now ?? (() => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  /** The files the running write changed (reported when it ends, also when it fails halfway). */
  let touched: WorktreeEvent[] = [];
  /** One write at a time (IMPLEMENTATION 3.7: one write queue per repository). */
  function write<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      touched = [];
      try {
        return await fn();
      } finally {
        const events = touched;
        touched = [];
        if (events.length > 0) o.onWorktreeChange?.(events);
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  // --- reading --------------------------------------------------------------------------------------------------

  async function config(key: string): Promise<string | null> {
    const v = await iso.getConfig({ fs, dir: DIR, gitdir: GITDIR, path: key });
    return v === undefined || v === null ? null : String(v);
  }

  async function head(): Promise<{ oid: string | null; branch: string | null }> {
    const branch = (await iso.currentBranch({ fs, dir: DIR, gitdir: GITDIR, fullname: false, test: false }).catch(() => undefined)) ?? null;
    return { oid: await refOid(store, 'HEAD'), branch };
  }

  async function readIndex(): Promise<IndexEntry[]> {
    const bytes = await fs.promises.readFile(`${GITDIR}/index`).catch((e: { code?: string }) => {
      if (e.code === 'ENOENT') return new Uint8Array();
      throw e;
    });
    return readIndexEntries(typeof bytes === 'string' ? enc.encode(bytes) : bytes);
  }

  const toWrite = (e: IndexEntry): IndexEntryToWrite => ({
    path: e.path,
    oid: e.oid,
    mode: e.mode,
    stat: e.stat,
    skipWorktree: e.skipWorktree,
    intentToAdd: e.intentToAdd,
    stage: e.stage,
  });

  async function writeIndex(entries: readonly IndexEntryToWrite[]): Promise<void> {
    await fs.promises.writeFile(`${GITDIR}/index`, await writeIndexFile(entries));
  }

  function requireNoConflicts(entries: readonly IndexEntry[], what: string): void {
    const paths = [...new Set(entries.filter((e) => e.stage !== 0).map((e) => e.path))];
    if (paths.length > 0) throw new GitEditError('MERGE_CONFLICT', `Resolve the conflicts before you ${what}.`, { details: { paths } });
  }

  /** A file in a tree by path; `null` when it is not there (or is a folder). */
  async function fileAt(tree: string | null, path: RelPath): Promise<TreeFile | null> {
    let at = tree;
    const parts = path.split('/');
    for (const [i, part] of parts.entries()) {
      const e = (await readTreeEntries(store, at)).find((x) => x.path === part);
      if (!e) return null;
      if (i === parts.length - 1) return e.type === 'tree' ? null : { oid: e.oid, mode: e.mode };
      if (e.type !== 'tree') return null;
      at = e.oid;
    }
    return null;
  }

  /** Every file of `tree` under `prefix` (one file, or a folder's). */
  async function filesUnder(tree: string | null, prefix: RelPath): Promise<Map<RelPath, TreeFile>> {
    if (prefix === '') return flatTree(store, tree);
    const file = await fileAt(tree, prefix);
    if (file) return new Map([[prefix, file]]);
    let at = tree;
    for (const part of prefix.split('/')) {
      const e = (await readTreeEntries(store, at)).find((x) => x.path === part);
      if (!e || e.type !== 'tree') return new Map();
      at = e.oid;
    }
    return flatTree(store, at, prefix);
  }

  async function readBlob(oid: string): Promise<Uint8Array> {
    return (await iso.readBlob({ ...base, oid })).blob;
  }

  /** Makes sure the blobs are here, downloading the missing ones in one go; offline: `NOT_FOUND`. */
  async function ensureBlobs(oids: Iterable<string>, signal?: AbortSignal): Promise<void> {
    const missing: string[] = [];
    for (const oid of new Set(oids)) if (!(await hasObject(store, oid))) missing.push(oid);
    if (missing.length === 0) return;
    if (o.fetchMissing) await o.fetchMissing(missing, signal);
    for (const oid of missing)
      if (!(await hasObject(store, oid)))
        throw new GitEditError('NOT_FOUND', 'Some files are not in the browser yet. Connect to the internet and try again.', {
          retryable: true,
          details: { reason: 'not-downloaded', oid },
        });
  }

  async function worktreeBytes(path: RelPath): Promise<Uint8Array | null> {
    try {
      const b = await fs.promises.readFile(`/${path}`);
      return typeof b === 'string' ? enc.encode(b) : b;
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOENT' || (e as { code?: string }).code === 'EISDIR' || (e as { code?: string }).code === 'ENOTDIR') return null;
      throw e;
    }
  }

  async function statOf(path: RelPath): Promise<IndexEntryToWrite['stat']> {
    const s = await fs.promises.lstat(`/${path}`);
    return { mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size, ino: s.ino };
  }

  async function writeWorktree(path: RelPath, bytes: Uint8Array, at: AttributesAt): Promise<IndexEntryToWrite['stat']> {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++)
      await fs.promises.mkdir(`/${parts.slice(0, i).join('/')}`).catch((e: { code?: string }) => {
        if (e.code !== 'EEXIST') throw e;
      });
    const existed = await fs.promises.lstat(`/${path}`).then(
      () => true,
      () => false,
    );
    await fs.promises.writeFile(`/${path}`, o.worktreeFilters ? await o.worktreeFilters.toWorktree(path, bytes, at) : bytes);
    touched.push({ type: existed ? 'update' : 'create', path });
    return statOf(path);
  }

  /** Removes a worktree file and the folders it leaves empty, as git does. */
  async function removeWorktree(path: RelPath): Promise<void> {
    const removed = await fs.promises.unlink(`/${path}`).then(
      () => true,
      (e: { code?: string }) => {
        if (e.code !== 'ENOENT') throw e;
        return false;
      },
    );
    if (removed) touched.push({ type: 'delete', path });
    const parts = path.split('/');
    for (let i = parts.length - 1; i > 0; i--) {
      const dir = `/${parts.slice(0, i).join('/')}`;
      const left = await fs.promises.readdir(dir).catch(() => null);
      if (left === null || left.length > 0) break;
      await fs.promises.rmdir(dir).catch(() => {});
    }
  }

  /** Whether the worktree file differs from the index entry (hashing only when its times or size changed). */
  async function worktreeDiffers(e: IndexEntry | undefined, path: RelPath): Promise<boolean> {
    const bytes = await worktreeBytes(path);
    if (!e) return bytes !== null;
    if (bytes === null) return true;
    const s = await statOf(path);
    if (s && e.stat.size === s.size && e.stat.mtimeMs === s.mtimeMs && e.stat.ctimeMs === s.ctimeMs && e.stat.mtimeMs !== 0) return false;
    if ((await iso.hashBlob({ object: bytes })).oid === e.oid) return false;
    // A checkout git made with CRLF: the file as git reads it (a blob committed with CRLF matched above, as in git).
    return !o.worktreeFilters || (await iso.hashBlob({ object: await o.worktreeFilters.fromWorktree(path, bytes) })).oid !== e.oid;
  }

  /** The working-tree file as git would read it into the repository (see {@link WorktreeFilters.fromWorktree}). */
  async function cleanWorktreeBytes(path: RelPath): Promise<Uint8Array | null> {
    const bytes = await worktreeBytes(path);
    return bytes && o.worktreeFilters ? o.worktreeFilters.fromWorktree(path, bytes) : bytes;
  }

  /** Lets {@link WorktreeFilters.beforeWrite} refuse a write before it changes anything. */
  async function checkWorktreeWrites(writes: Iterable<WorktreeWrite>, at: AttributesAt): Promise<void> {
    const list = [...new Map([...writes].map((w) => [w.path, w])).values()];
    if (list.length > 0) await o.worktreeFilters?.beforeWrite?.(list, at);
  }

  /** The attributes files of a tree ({@link AttributesAt}); a blob that is not here reads as none. */
  const attributesInTree =
    (tree: string | null): AttributesAt =>
    async (path) => {
      const f = await fileAt(tree, path).catch(() => null);
      return f ? dec.decode(await readBlob(f.oid).catch(() => new Uint8Array())) : null;
    };

  /** The attributes files the index holds. */
  const attributesInIndex =
    (index: readonly IndexEntry[]): AttributesAt =>
    async (path) => {
      const e = index.find((x) => x.stage === 0 && x.path === path);
      return e ? dec.decode(await readBlob(e.oid).catch(() => new Uint8Array())) : null;
    };

  async function identity(): Promise<Ident> {
    const name = await config('user.name');
    const email = await config('user.email');
    const fallback = name && email ? null : await o.identity?.().catch(() => null);
    const who = { name: name ?? fallback?.name ?? null, email: email ?? fallback?.email ?? null };
    if (!who.name || !who.email)
      throw new GitEditError('CONFIG_INVALID', 'Tell GitEdit your name and email before you commit: git writes them into every commit.', {
        details: { reason: 'web-identity' },
      });
    // git writes them between `<` and `>` on one line of the commit: anything else would break the commit's header.
    if (/[<>\r\n\0]/.test(who.name) || /[<>\s\0]/.test(who.email))
      throw new GitEditError('CONFIG_INVALID', 'Your name or email for commits has a character git cannot write (<, > or a line break). Enter them again.', {
        details: { reason: 'web-identity' },
      });
    return { name: who.name, email: who.email };
  }

  function signature(who: Ident, at: Date) {
    return { name: who.name, email: who.email, timestamp: Math.floor(at.getTime() / 1000), timezoneOffset: at.getTimezoneOffset() };
  }

  async function writeCommit(c: {
    message: string;
    tree: string;
    parent: readonly string[];
    author: ReturnType<typeof signature>;
    committer: ReturnType<typeof signature>;
  }) {
    return iso.writeCommit({ ...base, commit: { message: c.message, tree: c.tree, parent: [...c.parent], author: c.author, committer: c.committer } });
  }

  /** Moves the current branch (or a detached HEAD) to `oid`. */
  async function moveHead(oid: string): Promise<void> {
    const h = await head();
    await iso.writeRef({ ...base, ref: h.branch ? `refs/heads/${h.branch}` : 'HEAD', value: oid, force: true });
  }

  // --- switching commits ----------------------------------------------------------------------------------------

  /**
   * Makes the index and the checked-out files those of commit `to` (from `from`), touching only the files that differ
   * between them. Uncommitted changes to other files stay. Where they overlap a file that changes, `merge` combines a
   * worktree edit with the incoming one (a pull's autostash); otherwise, or when they do not combine, nothing changes
   * and it fails with `DIRTY_WORKTREE` (`details.paths`).
   */
  async function switchCommit(from: string | null, to: string, opts: { merge: boolean; signal?: AbortSignal }): Promise<void> {
    const [a, b] = await Promise.all([treeOf(store, from), treeOf(store, to)]);
    const changes = await diffTreeIds(store, a, b);
    if (changes.length === 0) return;
    const index = await readIndex();
    requireNoConflicts(index, 'switch');
    const byPath = new Map(index.filter((e) => e.stage === 0).map((e) => [e.path, e]));
    const blocked: RelPath[] = [];
    const merged = new Map<RelPath, Uint8Array>();
    const wantBlobs = new Set<string>();
    const mergeInputs: { path: RelPath; base: string; theirs: string; ours: Uint8Array }[] = [];
    for (const c of changes) {
      const e = byPath.get(c.path);
      const inCheckout = o.include(c.path);
      if (c.b && inCheckout) wantBlobs.add(c.b.oid);
      const staged = (e?.oid ?? null) !== (c.a?.oid ?? null) || (e !== undefined && c.a !== undefined && e.mode !== c.a.mode);
      if (staged) {
        // Already what `to` has (the same edit staged here): nothing to keep.
        if (e && c.b && e.oid === c.b.oid && e.mode === c.b.mode && !(await worktreeDiffers(e, c.path))) continue;
        blocked.push(c.path);
        continue;
      }
      if (e?.skipWorktree || !inCheckout) continue;
      if (!(await worktreeDiffers(e, c.path))) continue;
      const ours = await cleanWorktreeBytes(c.path);
      if (!e) {
        // A new file of `to` where an untracked file of the same content is: nothing is lost.
        if (ours && c.b && (await iso.hashBlob({ object: ours })).oid === c.b.oid) continue;
        blocked.push(c.path);
        continue;
      }
      if (opts.merge && ours && c.a && c.b && !looksBinary(ours)) {
        mergeInputs.push({ path: c.path, base: c.a.oid, theirs: c.b.oid, ours });
        wantBlobs.add(c.a.oid);
        continue;
      }
      blocked.push(c.path);
    }
    if (blocked.length > 0)
      throw new GitEditError('DIRTY_WORKTREE', `Your uncommitted changes to ${fileList(blocked)} would be overwritten. Commit them or undo them first.`, {
        details: { paths: blocked },
      });
    // A file where an incoming file needs a folder (or a folder where it needs a file) that the switch does not remove:
    // found before anything changes, so a switch never stops halfway.
    const removing = new Set(changes.filter((c) => !c.b && o.include(c.path)).map((c) => c.path as string));
    const kindAt = (p: string) =>
      fs.promises.lstat(`/${p}`).then(
        (st: { isDirectory(): boolean }) => (st.isDirectory() ? 'dir' : 'file'),
        () => null,
      );
    // A folder where a file comes is in the way unless every file in it goes (a folder replaced by a file).
    const onlyRemoved = async (folder: string): Promise<boolean> => {
      for (const name of (await fs.promises.readdir(`/${folder}`)) as string[]) {
        const p = `${folder}/${name}`;
        if ((await kindAt(p)) === 'dir' ? !(await onlyRemoved(p)) : !removing.has(p)) return false;
      }
      return true;
    };
    for (const c of changes) {
      if (!c.b || !o.include(c.path)) continue;
      const parts = c.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const folder = parts.slice(0, i).join('/');
        if (!removing.has(folder) && (await kindAt(folder)) === 'file') blocked.push(folder as RelPath);
      }
      if ((await kindAt(c.path)) === 'dir' && !(await onlyRemoved(c.path))) blocked.push(c.path);
    }
    if (blocked.length > 0)
      throw new GitEditError('DIRTY_WORKTREE', `${fileList([...new Set(blocked)])} is in the way of the incoming files. Move or delete it first.`, {
        details: { paths: [...new Set(blocked)], reason: 'in-the-way' },
      });
    // The attributes of the version switched to (git checks out with the new index's `.gitattributes`).
    const at = attributesInTree(b);
    await checkWorktreeWrites(
      changes.filter((c) => o.include(c.path)).map((c) => ({ path: c.path, mode: c.b?.mode ?? null })),
      at,
    );
    await ensureBlobs(wantBlobs, opts.signal);
    for (const m of mergeInputs) {
      const out = mergeText(await readBlob(m.base), m.ours, await readBlob(m.theirs));
      if (!out) blocked.push(m.path);
      else merged.set(m.path, out);
    }
    if (blocked.length > 0)
      throw new GitEditError('DIRTY_WORKTREE', `Your uncommitted changes to ${fileList(blocked)} overlap the incoming ones. Commit them first.`, {
        details: { paths: blocked, reason: 'overlap' },
      });
    // Everything needed is here: now change the files, then the index.
    if (opts.signal?.aborted) throw new GitEditError('CANCELLED', 'Stopped.');
    const next = new Map<string, IndexEntryToWrite>(index.map((e) => [`${e.path}\0${e.stage}`, toWrite(e)]));
    // Removals first: a file the switch deletes may be the folder of an incoming one.
    for (const c of changes) {
      if (c.b) continue;
      next.delete(`${c.path}\0${0}`);
      if (o.include(c.path)) await removeWorktree(c.path);
    }
    for (const c of changes) {
      const key = `${c.path}\0${0}`;
      const inCheckout = o.include(c.path);
      if (!c.b) continue;
      let stat: IndexEntryToWrite['stat'] = null;
      if (inCheckout) {
        const own = merged.get(c.path);
        const written = await writeWorktree(c.path, own ?? (await readBlob(c.b.oid)), at);
        // A merged edit stays an uncommitted change: no times recorded, so status compares the content.
        stat = own ? null : written;
      }
      next.set(key, { path: c.path, oid: c.b.oid, mode: c.b.mode, stat, skipWorktree: !inCheckout });
    }
    await writeIndex([...next.values()]);
  }

  // --- the remote ------------------------------------------------------------------------------------------------

  async function remoteNames(): Promise<string[]> {
    return (await iso.listRemotes({ fs, dir: DIR, gitdir: GITDIR })).map((r) => r.remote);
  }

  async function defaultRemote(explicit?: string, upstreamRemote?: string | null): Promise<string> {
    const remotes = await remoteNames();
    if (explicit !== undefined) {
      if (!remotes.includes(explicit)) throw new GitEditError('INVALID_ARGUMENT', `There is no remote named "${explicit}".`, { details: { remote: explicit } });
      return explicit;
    }
    if (upstreamRemote && remotes.includes(upstreamRemote)) return upstreamRemote;
    if (remotes.includes('origin')) return 'origin';
    const first = remotes[0];
    if (!first) throw new GitEditError('NO_UPSTREAM', 'This repository has no remote.', { details: { reason: 'no-remote' } });
    return first;
  }

  async function remoteOptions(remote: string, push: boolean, signal?: AbortSignal): Promise<RemoteOptions> {
    const url = (push ? await config(`remote.${remote}.pushurl`) : null) ?? (await config(`remote.${remote}.url`));
    if (!url) throw new GitEditError('NO_UPSTREAM', `The remote "${remote}" has no address.`, { details: { reason: 'no-remote' } });
    if (!o.transport) throw new GitEditError('NETWORK', 'The web app has no connection to git hosts here.', { retryable: false });
    const t = await o.transport(url);
    return { url, http: t.http, ...(t.headers ? { headers: t.headers } : {}), ...(signal ? { signal } : {}) };
  }

  async function upstreamOf(branch: string): Promise<{ remote: string; branch: string } | null> {
    const remote = await config(`branch.${branch}.remote`);
    const merge = await config(`branch.${branch}.merge`);
    if (!remote || !merge || remote === '.') return null;
    return { remote, branch: merge.replace(/^refs\/heads\//, '') };
  }

  /** The remote's branches as this repository last fetched them, by the remote's own ref name (`refs/heads/x`). */
  async function trackingTips(remote: string): Promise<Map<string, string>> {
    const names = await iso.listBranches({ fs, dir: DIR, gitdir: GITDIR, remote }).catch(() => [] as string[]);
    const out = new Map<string, string>();
    for (const n of names) {
      if (n === 'HEAD') continue;
      const oid = await refOid(store, `refs/remotes/${remote}/${n}`);
      if (oid) out.set(`refs/heads/${n}`, oid);
    }
    return out;
  }

  async function doFetch(remote: string, op: WebRemoteOp & { prune?: boolean }): Promise<FetchResult> {
    const r = await webFetch({
      ...(await remoteOptions(remote, false, op.signal)),
      store,
      remote,
      prune: op.prune === true,
      maxPackBytes: o.maxPackBytes,
      onProgress: (p) =>
        op.onProgress?.(
          p.phase === 'connecting'
            ? { phase: 'connecting', message: 'Connecting' }
            : { phase: 'receiving', message: p.bytes ? `Downloading · ${(p.bytes / (1024 * 1024)).toFixed(1)} MB` : 'Downloading' },
        ),
    });
    return { remote, updatedRefs: r.updatedRefs, fetchedAt: Date.now() };
  }

  /** The error for a ref the remote refused, as the CLI engine maps `push --porcelain`'s `!`. */
  function rejected(reason: string, remoteMessages: readonly string[], ref: string): GitEditError {
    const text = `${reason}\n${remoteMessages.join('\n')}`;
    const code = /protected|GH006|GH013/i.test(text)
      ? 'PROTECTED_BRANCH'
      : /non-fast-forward|fetch first|stale info|already exists|updated since checkout/i.test(reason)
        ? 'NON_FAST_FORWARD'
        : 'REMOTE_REJECTED';
    const message =
      code === 'NON_FAST_FORWARD'
        ? 'The remote has changes you do not have yet. Pull first, then push again.'
        : code === 'PROTECTED_BRANCH'
          ? 'This branch is protected on the remote. Push your work to another branch and open a pull request.'
          : `The remote refused the push: ${reason}`;
    return new GitEditError(code, message, { details: { reason, remoteMessages, ref } });
  }

  async function commitResultOf(oid: string, branch: string | null): Promise<CommitResult> {
    const c = await readCommit(store, oid);
    const parentTree = c.parent[0] ? await treeOf(store, c.parent[0]) : null;
    const changes = await diffTreeIds(store, parentTree, c.tree);
    let additions = 0;
    let deletions = 0;
    for (const ch of changes) {
      try {
        const before = ch.a ? await readBlob(ch.a.oid) : new Uint8Array();
        const after = ch.b ? await readBlob(ch.b.oid) : new Uint8Array();
        if (looksBinary(before) || looksBinary(after)) continue;
        const s = lineStat(before, after);
        additions += s.additions;
        deletions += s.deletions;
      } catch (e) {
        // A version that is not in the browser (outside the checkout): counted as a file only.
        if (!isNotFound(e)) throw e;
      }
    }
    return { oid, branch, summary: { files: changes.length, additions, deletions }, hooks: [] };
  }

  function conflictError(paths: readonly RelPath[], what: string): GitEditError {
    return new GitEditError(
      'MERGE_CONFLICT',
      `${what} change the same lines of ${fileList(paths)}. The browser cannot combine them yet: use the desktop app for this pull, or undo one of the changes.`,
      { details: { reason: 'web-conflict', paths } },
    );
  }

  async function branchFor(name: string): Promise<string> {
    const problem = branchNameProblem(name);
    if (problem) throw new GitEditError('INVALID_REF', `"${name}" is not a valid branch name. ${problem}`, { details: { name } });
    return `refs/heads/${name}`;
  }

  /** A branch whose name is a folder of another one (`docs` and `docs/x`) cannot be stored next to it. */
  async function refClash(name: string): Promise<string | null> {
    const branches = await iso.listBranches({ fs, dir: DIR, gitdir: GITDIR });
    return branches.find((b) => b !== name && (b.startsWith(`${name}/`) || name.startsWith(`${b}/`))) ?? null;
  }

  async function setUpstream(branch: string, remote: string, remoteBranch: string): Promise<void> {
    await iso.setConfig({ fs, dir: DIR, gitdir: GITDIR, path: `branch.${branch}.remote`, value: remote });
    await iso.setConfig({ fs, dir: DIR, gitdir: GITDIR, path: `branch.${branch}.merge`, value: `refs/heads/${remoteBranch}` });
  }

  // --- the API ---------------------------------------------------------------------------------------------------

  return {
    stage: (paths) =>
      write(async () => {
        if (paths.length === 0) return;
        const filters = o.worktreeFilters;
        await webStage({
          fs,
          dir: DIR,
          gitdir: GITDIR,
          cache: store.cache,
          paths,
          ...(filters
            ? {
                clean: async (p, file, indexOid) => filters.fromWorktree(p, file, { indexHasCr: indexOid !== null && (await readBlob(indexOid)).includes(13) }),
              }
            : {}),
        });
      }),

    unstage: (paths) =>
      write(async () => {
        if (paths.length === 0) return;
        const h = await head();
        const tree = await treeOf(store, h.oid);
        const index = await readIndex();
        const next = index.filter((e) => !paths.some((p) => under(e.path, p))).map(toWrite);
        const old = new Map(index.filter((e) => e.stage === 0).map((e) => [e.path, e]));
        for (const p of paths) {
          for (const [path, f] of await filesUnder(tree, p)) {
            const e = old.get(path);
            const same = e && e.oid === f.oid && e.mode === f.mode;
            next.push({ path, oid: f.oid, mode: f.mode, stat: same ? e.stat : null, skipWorktree: e?.skipWorktree ?? !o.include(path) });
          }
        }
        await writeIndex(next);
      }),

    discard: (paths) =>
      write(async () => {
        if (paths.length === 0) return;
        const entries = (await o.status()).filter((s) => paths.some((p) => under(s.path, p)));
        const unmerged = entries.filter((e) => e.kind === 'unmerged').map((e) => e.path);
        if (unmerged.length > 0)
          throw new GitEditError('MERGE_CONFLICT', 'Resolve or abort the conflict before discarding these files.', { details: { paths: unmerged } });
        const index = await readIndex();
        const byPath = new Map(index.filter((e) => e.stage === 0).map((e) => [e.path, e]));
        const restore = entries.filter((e) => e.kind === 'tracked' && e.worktree !== 'unmodified').map((e) => e.path);
        const at = attributesInIndex(index);
        await checkWorktreeWrites(
          restore.map((p) => ({ path: p, mode: byPath.get(p)?.mode ?? null })),
          at,
        );
        await ensureBlobs(restore.map((p) => byPath.get(p)?.oid).filter((x): x is string => !!x));
        const stats = new Map<RelPath, IndexEntryToWrite['stat']>();
        for (const p of restore) {
          const e = byPath.get(p);
          if (e) stats.set(p, await writeWorktree(p, await readBlob(e.oid), at));
        }
        for (const e of entries) if (e.kind === 'untracked' && !e.nestedRepository) await removeWorktree(e.path);
        if (stats.size > 0) await writeIndex(index.map((e) => (e.stage === 0 && stats.has(e.path) ? { ...toWrite(e), stat: stats.get(e.path)! } : toWrite(e))));
      }),

    restore: (paths, ro) =>
      write(async () => {
        if (paths.length === 0) return;
        const source = await resolveCommit(ro.source);
        const tree = await treeOf(store, source);
        const index = await readIndex();
        const wanted = new Map<RelPath, TreeFile>();
        for (const p of paths) for (const [path, f] of await filesUnder(tree, p)) wanted.set(path, f);
        // A path neither that version nor the index knows: git restore refuses it too (and nothing changes).
        const unknown = paths.filter((p) => ![...wanted.keys()].some((w) => under(w, p)) && !index.some((e) => under(e.path, p)));
        if (unknown.length > 0)
          throw new GitEditError('NOT_FOUND', `${fileList(unknown)} is not in that version, and git does not track it.`, { details: { paths: unknown } });
        // Files under the paths that the source does not have: gone from the worktree (and the index with `staged`).
        const tracked = index.filter((e) => e.stage === 0 && paths.some((p) => under(e.path, p)) && !wanted.has(e.path));
        // git restores with the index's attributes; with `staged`, the index gets that version's first.
        const at = ro.staged ? attributesInTree(tree) : attributesInIndex(index);
        await checkWorktreeWrites(
          [
            ...[...wanted].filter(([p]) => o.include(p)).map(([path, f]) => ({ path, mode: f.mode })),
            ...tracked.filter((e) => !e.skipWorktree).map((e) => ({ path: e.path, mode: null })),
          ],
          at,
        );
        await ensureBlobs([...wanted].filter(([p]) => o.include(p)).map(([, f]) => f.oid));
        const stats = new Map<RelPath, IndexEntryToWrite['stat']>();
        for (const [path, f] of wanted) if (o.include(path)) stats.set(path, await writeWorktree(path, await readBlob(f.oid), at));
        for (const e of tracked) if (!e.skipWorktree) await removeWorktree(e.path);
        if (!ro.staged) {
          // Only the worktree: entries whose content is unchanged get the new times.
          await writeIndex(
            index.map((e) =>
              e.stage === 0 && stats.has(e.path) && wanted.get(e.path)?.oid === e.oid ? { ...toWrite(e), stat: stats.get(e.path)! } : toWrite(e),
            ),
          );
          return;
        }
        const next = index.filter((e) => !paths.some((p) => under(e.path, p))).map(toWrite);
        for (const [path, f] of wanted) next.push({ path, oid: f.oid, mode: f.mode, stat: stats.get(path) ?? null, skipWorktree: !o.include(path) });
        await writeIndex(next);
      }),

    recordMoves: (moves) =>
      write(async () => {
        if (moves.length === 0) return;
        const index = await readIndex();
        requireNoConflicts(index, 'move files');
        const next = index.map((e) => {
          const m = moves.find((x) => under(e.path, x.from));
          if (!m) return toWrite(e);
          // No times: status compares the content once, and shows a rename of the same file.
          return { ...toWrite(e), path: (m.to + e.path.slice(m.from.length)) as RelPath, stat: null };
        });
        await writeIndex(next);
      }),

    async isTracked(path) {
      return (await readIndex()).some((e) => under(e.path, path));
    },

    commit: (co) =>
      write(async () => {
        if (co.only && co.only.length > 0) throw new GitEditError('UNSUPPORTED', 'Committing only some files is not available in the browser yet.');
        const index = await readIndex();
        requireNoConflicts(index, 'commit');
        const h = await head();
        const who = await identity();
        const amended = co.amend && h.oid ? await readCommit(store, h.oid) : null;
        const parents = amended ? amended.parent : h.oid ? [h.oid] : [];
        const baseTree = h.oid ? await treeOf(store, h.oid) : null;
        const files = new Map<RelPath, TreeFile>();
        // An intent-to-add entry (`git add -N`) is not committed.
        for (const e of index) if (e.stage === 0 && !e.intentToAdd) files.set(e.path, { oid: e.oid, mode: e.mode });
        const tree = (await writeTreeOf(store, files, baseTree)).oid;
        if (!amended && (tree === baseTree || (h.oid === null && files.size === 0)))
          throw new GitEditError('NOTHING_TO_COMMIT', 'There are no staged changes to commit.');
        let message = cleanupMessage(co.message);
        // Checked before the sign-off: a message of only a Signed-off-by line is empty to git too.
        if (message === '') throw new GitEditError('INVALID_ARGUMENT', 'Write a commit message first.');
        if (co.signoff) message = appendSignoff(message, who);
        const at = now();
        const oid = await writeCommit({
          message,
          tree,
          parent: parents,
          author: amended ? amended.author : signature(who, at),
          committer: signature(who, at),
        });
        await moveHead(oid);
        return commitResultOf(oid, h.branch);
      }),

    createBranch: (name, start) =>
      write(async () => {
        const ref = await branchFor(name);
        if (await refOid(store, ref)) throw new GitEditError('BRANCH_EXISTS', `A branch named "${name}" already exists.`, { details: { name } });
        const clash = await refClash(name);
        if (clash)
          throw new GitEditError('INVALID_REF', `"${name}" cannot be created because the branch "${clash}" exists.`, {
            details: { name, conflictsWith: clash },
          });
        const oid = start !== undefined ? await resolveCommit(start) : (await head()).oid;
        if (!oid) throw new GitEditError('INVALID_REF', 'There is no commit to start a branch from yet.');
        await iso.writeRef({ ...base, ref, value: oid });
      }),

    deleteBranch: (name, d = {}) =>
      write(async () => {
        const ref = await branchFor(name);
        const h = await head();
        if (h.branch === name)
          throw new GitEditError('INVALID_ARGUMENT', 'You cannot delete the branch you are on. Switch to another branch first.', { details: { name } });
        const tip = await refOid(store, ref);
        if (!tip) throw new GitEditError('INVALID_REF', `There is no branch named "${name}".`, { details: { name } });
        if (!d.force) {
          const up = await upstreamOf(name);
          const upRef = up ? `refs/remotes/${up.remote}/${up.branch}` : null;
          const upOid = upRef ? await refOid(store, upRef) : null;
          let merged: boolean;
          if (!d.withUpstream) merged = upOid ? await isAncestor(store, tip, upOid) : h.oid ? await isAncestor(store, tip, h.oid) : false;
          else {
            merged = h.oid ? await isAncestor(store, tip, h.oid) : false;
            if (!merged) {
              const others: string[] = [];
              for (const b of await iso.listBranches({ fs, dir: DIR, gitdir: GITDIR })) if (b !== name) others.push(`refs/heads/${b}`);
              for (const r of await remoteNames())
                for (const b of await iso.listBranches({ fs, dir: DIR, gitdir: GITDIR, remote: r }).catch(() => [] as string[]))
                  if (b !== 'HEAD' && `refs/remotes/${r}/${b}` !== upRef) others.push(`refs/remotes/${r}/${b}`);
              for (const other of others) {
                const oid = await refOid(store, other);
                if (oid && (await isAncestor(store, tip, oid))) {
                  merged = true;
                  break;
                }
              }
            }
          }
          if (!merged)
            throw new GitEditError('CONFLICT', `"${name}" has commits that are not merged anywhere. Delete it anyway to lose them.`, {
              details: { name, reason: 'unmerged' },
            });
        }
        await iso.deleteRef({ ...base, ref });
        await iso.setConfig({ fs, dir: DIR, gitdir: GITDIR, path: `branch.${name}.remote`, value: undefined }).catch(() => {});
        await iso.setConfig({ fs, dir: DIR, gitdir: GITDIR, path: `branch.${name}.merge`, value: undefined }).catch(() => {});
      }),

    checkout: (target, co) =>
      write(async () => {
        const h = await head();
        const remotes = await remoteNames();
        let branch: string | null = null;
        let createdFrom: string | undefined;
        let oid: string;
        const local = branchNameProblem(target) === null ? await refOid(store, `refs/heads/${target}`) : null;
        const remote = remotes.find((r) => target.startsWith(`${r}/`));
        const tracking = remote ? await refOid(store, `refs/remotes/${target}`) : null;
        if (local) {
          branch = target;
          oid = local;
        } else if (remote && tracking) {
          branch = target.slice(remote.length + 1);
          const existing = await refOid(store, `refs/heads/${branch}`);
          if (existing) oid = existing;
          else {
            await branchFor(branch);
            // Checked before any file changes: the branch could not be written after the switch.
            const clash = await refClash(branch);
            if (clash)
              throw new GitEditError('INVALID_REF', `"${branch}" cannot be created because the branch "${clash}" exists.`, {
                details: { name: branch, conflictsWith: clash },
              });
            oid = tracking;
            createdFrom = target;
          }
        } else oid = await resolveCommit(target);
        if (co.localChanges !== 'carry') {
          const st = await o.status();
          const dirty = st.some((e) => e.kind === 'unmerged' || (e.kind === 'tracked' && (e.index !== 'unmodified' || e.worktree !== 'unmodified')));
          if (dirty && co.localChanges === 'fail')
            throw new GitEditError('DIRTY_WORKTREE', 'You have uncommitted changes. Commit them or set them aside first.');
          if (dirty || (co.localChanges === 'stash' && st.some((e) => e.kind === 'untracked')))
            throw new GitEditError('UNSUPPORTED', 'Setting changes aside is not available in the browser yet. Commit them, or take them to the other branch.', {
              details: { reason: 'web-stash' },
            });
        }
        await switchCommit(h.oid, oid, { merge: false, ...(co.signal ? { signal: co.signal } : {}) });
        if (createdFrom && branch && remote) {
          await iso.writeRef({ ...base, ref: `refs/heads/${branch}`, value: oid });
          await setUpstream(branch, remote, branch);
        }
        if (branch) await iso.writeRef({ ...base, ref: 'HEAD', value: `refs/heads/${branch}`, symbolic: true, force: true });
        else await iso.writeRef({ ...base, ref: 'HEAD', value: oid, force: true });
        return { branch: branch ?? oid, oid, ...(createdFrom ? { createdFrom } : {}) };
      }),

    fetch: (fo = {}) =>
      write(async () => {
        const h = await head();
        const up = h.branch ? await upstreamOf(h.branch) : null;
        return doFetch(await defaultRemote(fo.remote, up?.remote), fo);
      }),

    pull: (po) =>
      write(async () => {
        const h = await head();
        if (!h.branch) throw new GitEditError('INVALID_REF', 'You are not on a branch. Switch to a branch before pulling.');
        const up = await upstreamOf(h.branch);
        if (!up) {
          if ((await remoteNames()).length === 0)
            throw new GitEditError('NO_UPSTREAM', 'This repository has no remote to pull from.', { details: { reason: 'no-remote' } });
          throw new GitEditError('NO_UPSTREAM', 'This branch has no upstream branch to pull from.');
        }
        const rebaseCfg = po.override ? null : await config('pull.rebase');
        const ffCfg = po.override ? null : await config('pull.ff');
        const strategy = rebaseCfg === 'true' ? 'rebase' : rebaseCfg === 'false' ? 'merge' : ffCfg === 'only' ? 'ff-only' : po.strategy;
        po.onProgress?.({ phase: 'fetch', message: 'Fetching' });
        await doFetch(up.remote, po);
        const theirs = await refOid(store, `refs/remotes/${up.remote}/${up.branch}`);
        if (!theirs) throw new GitEditError('NO_UPSTREAM', `The branch ${up.branch} is gone from ${up.remote}.`, { details: { reason: 'gone' } });
        const ours = h.oid;
        if (ours === theirs || (ours && (await isAncestor(store, theirs, ours)))) return { strategy, outcome: 'up-to-date', head: ours ?? theirs };
        const signal = po.signal ? { signal: po.signal } : {};
        if (!ours || (await isAncestor(store, ours, theirs))) {
          po.onProgress?.({ phase: 'checkout', message: 'Updating files' });
          await switchCommit(ours, theirs, { merge: true, ...signal });
          await moveHead(theirs);
          return { strategy, outcome: 'fast-forward', head: theirs };
        }
        if (strategy === 'ff-only')
          throw new GitEditError('NON_FAST_FORWARD', 'Your branch and the remote have both changed, so it cannot simply move forward.', {
            details: { reason: 'ff-only' },
          });
        const who = await identity();
        const at = now();
        const merges = { store, ...(o.fetchMissing ? { fetchMissing: (oids: readonly string[]) => o.fetchMissing!(oids, po.signal) } : {}) };
        let tip: string;
        if (strategy === 'rebase') {
          po.onProgress?.({ phase: 'rebase', message: 'Putting your commits on top' });
          tip = theirs;
          // Oldest first, parents before children even when a clock was wrong; merge commits are left out, as `git
          // rebase` does.
          const mine = await parentsFirst(store, await commitsBetween(store, [ours], [theirs], po.signal));
          for (const oid of mine) {
            const c = await readCommit(store, oid);
            if (c.parent.length > 1) continue;
            const tipTree = (await treeOf(store, tip))!;
            const r = await mergeTrees(merges, c.parent[0] ? await treeOf(store, c.parent[0]) : null, tipTree, c.tree);
            if (!r.tree) throw conflictError(r.conflicts, 'Your commits and the ones on the remote');
            // Already on the remote (the same change): dropped, as git does.
            if (r.tree === tipTree) continue;
            tip = await writeCommit({ message: c.message, tree: r.tree, parent: [tip], author: c.author, committer: signature(who, at) });
          }
        } else {
          po.onProgress?.({ phase: 'merge', message: 'Merging' });
          const [mb] = await iso.findMergeBase({ ...base, oids: [ours, theirs] });
          const r = await mergeTrees(merges, mb ? await treeOf(store, mb as string) : null, await treeOf(store, ours), await treeOf(store, theirs));
          if (!r.tree) throw conflictError(r.conflicts, 'Your commits and the ones on the remote');
          const url = (await config(`remote.${up.remote}.url`)) ?? up.remote;
          tip = await writeCommit({
            message: `Merge branch '${up.branch}' of ${url}\n`,
            tree: r.tree,
            parent: [ours, theirs],
            author: signature(who, at),
            committer: signature(who, at),
          });
        }
        po.onProgress?.({ phase: 'checkout', message: 'Updating files' });
        await switchCommit(ours, tip, { merge: true, ...signal });
        await moveHead(tip);
        return { strategy, outcome: strategy === 'rebase' ? 'rebased' : 'merged', head: tip };
      }),

    push: (po = {}) =>
      write(async () => {
        const h = await head();
        const branch = po.branch ?? h.branch;
        if (!branch) throw new GitEditError('INVALID_REF', 'You are not on a branch. Switch to a branch before pushing.');
        if (branchNameProblem(branch) !== null || !(await refOid(store, `refs/heads/${branch}`)))
          throw new GitEditError('INVALID_REF', `There is no branch named "${branch}".`);
        const local = (await refOid(store, `refs/heads/${branch}`))!;
        const up = await upstreamOf(branch);
        const remote = await defaultRemote(po.remote, up?.remote);
        // A branch goes to the branch of its own name (`push.default=simple`), and then tracks it.
        const sameName = up !== null && up.remote === remote && up.branch === branch;
        const wantUpstream = po.setUpstream === true || (up !== null && !sameName);
        const dest = `refs/heads/${branch}`;
        const trackingRef = `refs/remotes/${remote}/${branch}`;
        const tracking = await refOid(store, trackingRef);
        let expectedOld: string | undefined;
        if (po.forceWithLease) {
          // --force-with-lease --force-if-includes: the remote tip last fetched, and only once it is part of this branch.
          if (tracking && !(await isAncestor(store, tracking, local))) throw rejected('stale info', [], dest);
          expectedOld = tracking ?? ZERO_OID;
        }
        const r = await webPush({
          ...(await remoteOptions(remote, true, po.signal)),
          store,
          updates: [{ ref: dest, next: local, ...(expectedOld !== undefined ? { expectedOld } : {}) }],
          known: await trackingTips(remote),
          maxPackBytes: o.maxPackBytes,
          ...(po.onProgress ? { onProgress: (p: { phase: string; message: string }) => po.onProgress!(p) } : {}),
        });
        const ref = r.refs[0]!;
        if (ref.status === 'rejected') throw rejected(ref.reason ?? 'rejected', r.remoteMessages, dest);
        await iso.writeRef({ ...base, ref: trackingRef, value: local, force: true });
        if (wantUpstream) await setUpstream(branch, remote, branch);
        const outcome: PushResult['outcome'] = ref.status === 'up-to-date' ? 'up-to-date' : ref.old === ZERO_OID ? 'created' : 'pushed';
        return { remote, ref: dest, outcome, remoteMessages: r.remoteMessages };
      }),

    unpushed: (signal) =>
      write(async () => {
        const h = await head();
        if (!h.oid) return 0;
        const tips: string[] = [];
        for (const remote of await remoteNames()) tips.push(...(await trackingTips(remote)).values());
        // Nothing fetched to compare with (no remote): not counted, rather than the whole history.
        if (tips.length === 0) return 0;
        return (await commitsBetween(store, [h.oid], tips, signal)).length;
      }),

    idle: (fn) => write(fn),

    deleteRemoteBranch: (trackingName, po = {}) =>
      write(async () => {
        const remotes = await remoteNames();
        const remote = remotes.filter((r) => trackingName.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
        const branch = remote ? trackingName.slice(remote.length + 1) : '';
        const tracking = `refs/remotes/${trackingName}`;
        if (!remote || !branch || branch === 'HEAD' || branchNameProblem(branch) !== null || !(await refOid(store, tracking)))
          throw new GitEditError('INVALID_REF', `There is no remote branch named "${trackingName}".`, { details: { name: trackingName } });
        const headTarget = await iso.resolveRef({ ...base, ref: `refs/remotes/${remote}/HEAD`, depth: 2 }).catch(() => null);
        if (headTarget === `refs/remotes/${remote}/${branch}`)
          throw new GitEditError('INVALID_ARGUMENT', `${branch} is the main branch of ${remote}. It cannot be deleted from here.`, {
            details: { name: trackingName, remote, reason: 'default-branch' },
          });
        const dest = `refs/heads/${branch}`;
        const r = await webPush({ ...(await remoteOptions(remote, true, po.signal)), store, updates: [{ ref: dest, next: null }] });
        const ref = r.refs[0]!;
        if (ref.status === 'rejected') throw rejected(ref.reason ?? 'rejected', r.remoteMessages, dest);
        await iso.deleteRef({ ...base, ref: tracking });
        return { remote, ref: dest, outcome: ref.status === 'already-gone' ? 'already-gone' : 'deleted', remoteMessages: r.remoteMessages };
      }),
  };

  /** A revision to a commit id (`INVALID_REF` when it is none). */
  async function resolveCommit(rev: string): Promise<string> {
    let oid: string | null = null;
    if (/^[0-9a-f]{40}$/i.test(rev)) oid = (await hasObject(store, rev.toLowerCase())) ? rev.toLowerCase() : null;
    else
      for (const ref of [rev, `refs/heads/${rev}`, `refs/remotes/${rev}`, `refs/tags/${rev}`]) {
        oid = await refOid(store, ref);
        if (oid) break;
      }
    if (!oid) throw new GitEditError('INVALID_REF', `"${rev}" is not a branch, tag or commit in this repository.`, { details: { rev } });
    for (let i = 0; i < 10; i++) {
      const { type, object } = await iso.readObject({ ...base, oid, format: 'parsed' });
      if (type === 'commit') return oid;
      if (type !== 'tag') break;
      oid = (object as { object: string }).object;
    }
    throw new GitEditError('INVALID_REF', `"${rev}" is not a commit.`, { details: { rev } });
  }
}

/** `a.md`, `a.md and b.md`, `a.md and 2 other files`. */
function fileList(paths: readonly string[]): string {
  return paths.length <= 2 ? paths.join(' and ') : `${paths[0]} and ${paths.length - 1} other files`;
}
