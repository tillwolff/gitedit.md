/**
 * The web engine's reads (D-12; the web plan's phase 2, "read-only web app"): what the shared app asks the host for while
 * it shows a repository (snapshot, status, index, revisions, blobs, history, tree diffs, branches, tags, remotes,
 * config), on isomorphic-git over the repository's {@link IsoGitFs}, in the shapes the CLI engine returns them, so the
 * app cannot tell the engines apart. The parity tests compare both on the same repositories (`test/web-reader.test.ts`).
 *
 * The repository is usually a sparse partial clone ({@link sparseClone}): blobs that were not downloaded (older
 * versions, files outside the checkout) are fetched on first read through `fetchMissing` when the shell gives one
 * (online); offline such a read fails with `NOT_FOUND` (`details.reason: 'not-downloaded'`).
 *
 * Operations in progress, conflicts and stashes are read from git's own files (`operation.ts`, `stash.ts`); `mergeTree`
 * previews a merge without writing anything, and `diffTrees({ numstat })` adds line counts (F57).
 *
 * Not covered yet (the web plan's later phases): blame. History follows renames of one path (`follow`) as
 * `git log --follow` does.
 */
import * as iso from 'isomorphic-git';
import { GitEditError, type RelPath } from '@gitedit/platform';
import type { LogOptions } from '../repo';
import {
  INDEX_REV,
  WORKTREE_REV,
  type BranchInfo,
  type CommitInfo,
  type ConflictEntry,
  type MergeTreeResult,
  type OperationState,
  type StashEntry,
  type FileChange,
  type GitIdentity,
  type Oid,
  type Page,
  type Person,
  type RepoLocation,
  type RepoSnapshot,
  type StatusEntry,
  type TagInfo,
  type UpstreamState,
} from '../types';
import type { IsoGitFs } from './fs';
import { readIndexEntries, type IndexEntry } from './index-file';
import { isoDate } from './dates';
import { looksBinary, mergeTreesFull } from './merge';
import { checkedTreeEntries } from './objects';
import { conflictsOf, operationFingerprint, readOperation } from './operation';
import { readStashes } from './stash';
import { lineStat } from './linestat';
import { comparePathBytes, detectRenames, type RenameCandidate } from './renames';
import type { SpanHash } from './similarity';
import { webStatus } from './status';

export interface WebRepoReaderOptions {
  readonly fs: IsoGitFs;
  readonly location: RepoLocation;
  /** Downloads blobs the partial clone does not have (online); absent or failing: such reads fail with `NOT_FOUND`. */
  readonly fetchMissing?: (oids: readonly Oid[], signal?: AbortSignal) => Promise<void>;
  /**
   * Whether a merge in progress is GitEdit's own (`OperationState.startedByGitEdit`): `true` (default) for a repository
   * in the browser's storage, which only GitEdit writes; `false` for a local folder, where desktop git may have left it.
   */
  readonly ownOperations?: boolean;
}

export interface WebRepoReader {
  snapshot(): Promise<RepoSnapshot>;
  /** `paths`: only these may have changed (see `WebStatusOptions.paths`); `pathspec` filters the result. */
  status(o?: { pathspec?: readonly RelPath[]; paths?: readonly RelPath[] }): Promise<StatusEntry[]>;
  indexEntries(o: { prefix?: RelPath; cursor: string | null; limit?: number }): Promise<{
    entries: { path: RelPath; oid: Oid; mode: string; stage: 0 | 1 | 2 | 3 }[];
    cursor: string | null;
  }>;
  resolve(rev: string): Promise<Oid>;
  readBlob(rev: string, path: RelPath): Promise<{ oid: Oid; bytes: Uint8Array }>;
  readBlobs(oids: readonly Oid[], signal?: AbortSignal): Promise<[Oid, Uint8Array][]>;
  log(o: Omit<LogOptions, 'signal'> & { signal?: AbortSignal }): Promise<Page<CommitInfo>>;
  /** `numstat`: line counts (`additions`, `deletions`; `binary` for binary files), when both versions can be read. */
  diffTrees(a: string, b: string, o?: { pathspec?: readonly RelPath[]; renames?: boolean; numstat?: boolean; signal?: AbortSignal }): Promise<FileChange[]>;
  /** The merge or rebase in progress (`MERGE_HEAD`, `rebase-merge`, …), as the CLI engine reports it. */
  operation(): Promise<OperationState | null>;
  /** The unmerged files with their index stages. */
  conflicts(): Promise<ConflictEntry[]>;
  /** The stash list, newest first. */
  stashes(): Promise<StashEntry[]>;
  /** What merging `theirs` into `ours` would do (`git merge-tree --write-tree`), without changing anything. */
  mergeTree(ours: string, theirs: string): Promise<MergeTreeResult>;
  mergeBase(a: string, b: string): Promise<Oid | null>;
  countCommits(from: string, to: string): Promise<number>;
  branches(o?: { includeRemote?: boolean }): Promise<BranchInfo[]>;
  tags(): Promise<TagInfo[]>;
  remotes(): Promise<{ name: string; fetchUrl: string; pushUrl: string }[]>;
  remoteUrl(remote?: string): Promise<string | null>;
  config(key: string): Promise<string | null>;
  identity(): Promise<GitIdentity>;
}

const DIR = '/';
const GITDIR = '/.git';

interface TreeEntry {
  readonly oid: string;
  readonly mode: string;
  /** A changed worktree file: its blob id is the content's hash, which git does not report (`newOid` absent). */
  readonly worktree?: boolean;
}

function person(p: { name: string; email: string; timestamp: number; timezoneOffset: number }): Person {
  return { name: p.name, email: p.email, date: isoDate(p.timestamp, p.timezoneOffset) };
}

/** Subject and body as git's `%s` and `%b`: the first paragraph joined into one line, the rest. */
function splitMessage(message: string): { subject: string; body: string } {
  const text = message.replace(/\r\n/g, '\n');
  const blank = text.search(/\n\s*\n/);
  const first = blank < 0 ? text : text.slice(0, blank);
  const rest = blank < 0 ? '' : text.slice(blank).replace(/^\s*\n/, '');
  return { subject: first.trim().replace(/\s*\n\s*/g, ' '), body: rest.replace(/\n+$/, rest === '' ? '' : '\n') };
}

const isNotFound = (e: unknown) => e instanceof iso.Errors.NotFoundError || (e as { code?: unknown } | null)?.code === 'NotFoundError';

function underPathspec(path: string, pathspec: readonly string[] | undefined): boolean {
  if (!pathspec || pathspec.length === 0) return true;
  return pathspec.some((p) => p === '' || p === '.' || path === p || path.startsWith(`${p.replace(/\/$/, '')}/`));
}

/** Whether a folder may hold files under `pathspec` (so the tree walk descends into it). */
function folderMayMatch(folder: string, pathspec: readonly string[] | undefined): boolean {
  if (!pathspec || pathspec.length === 0) return true;
  return pathspec.some((p) => p === '' || p === '.' || p === folder || p.startsWith(`${folder}/`) || folder.startsWith(`${p.replace(/\/$/, '')}/`));
}

/**
 * A revision split into its name and git's suffixes (`main~2^{tree}` → `main`, `['~2', '^{tree}']`), or `null` when
 * something else follows the name. A ref name never holds `~` or `^` (git check-ref-format), so the name ends at the
 * first of them; the suffixes are read with a sticky regex, one at a time (linear on any input).
 */
export function splitRevision(rev: string): { name: string; suffixes: string[] } | null {
  let at = rev.length;
  for (let i = 0; i < rev.length; i++) {
    const c = rev[i];
    if (c === '~' || c === '^') {
      at = i;
      break;
    }
  }
  const suffixes: string[] = [];
  const token = /~\d*|\^\{[a-z]*\}|\^\d*/y;
  token.lastIndex = at;
  while (token.lastIndex < rev.length) {
    const m = token.exec(rev);
    if (!m) return null;
    suffixes.push(m[0]);
  }
  return { name: rev.slice(0, at), suffixes };
}

export { isoDate };

export function createWebRepoReader(o: WebRepoReaderOptions): WebRepoReader {
  const { fs } = o;
  const cache = {};
  const renameCache = new Map<string, SpanHash>();
  const base = { fs, dir: DIR, gitdir: GITDIR, cache };

  const mtimeOf = async (path: string): Promise<number | null> => {
    try {
      return (await fs.promises.stat(path)).mtimeMs;
    } catch {
      return null;
    }
  };

  async function readIndex(): Promise<IndexEntry[]> {
    const bytes = await fs.promises.readFile(`${GITDIR}/index`).catch((e: { code?: string }) => {
      if (e.code === 'ENOENT') return new Uint8Array();
      throw e;
    });
    return readIndexEntries(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
  }

  async function config(key: string): Promise<string | null> {
    const v = await iso.getConfig({ fs, dir: DIR, gitdir: GITDIR, path: key });
    return v === undefined || v === null ? null : String(v);
  }

  /** A ref name, oid or abbreviation (without `~`/`^` suffixes) to an object id. */
  async function hasObject(oid: string): Promise<boolean> {
    try {
      await iso.readObject({ ...base, oid, format: 'deflated' });
      return true;
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
  }

  async function resolveName(name: string): Promise<string> {
    if (name === '' || name === '@') name = 'HEAD';
    if (/^[0-9a-f]{40}$/i.test(name)) {
      // Only an object this repository has: a commit of a branch that was not downloaded is unknown here, as for git.
      if (await hasObject(name.toLowerCase())) return name.toLowerCase();
      throw new GitEditError('INVALID_REF', `"${name}" is not a branch, tag or commit in this repository.`, { details: { rev: name } });
    }
    try {
      return await iso.resolveRef({ ...base, ref: name });
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    for (const prefix of ['refs/tags/', 'refs/heads/', 'refs/remotes/', 'refs/remotes/origin/']) {
      try {
        return await iso.resolveRef({ ...base, ref: `${prefix}${name}` });
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    if (/^[0-9a-f]{4,39}$/i.test(name)) {
      try {
        return await iso.expandOid({ ...base, oid: name.toLowerCase() });
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    throw new GitEditError('INVALID_REF', `"${name}" is not a branch, tag or commit in this repository.`, { details: { rev: name } });
  }

  /** The commit an object (a tag, possibly annotated) points to. */
  async function peelToCommit(oid: string): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const { type, object } = await iso.readObject({ ...base, oid, format: 'parsed' });
      if (type === 'commit') return oid;
      if (type === 'tag') {
        oid = (object as { object: string }).object;
        continue;
      }
      throw new GitEditError('INVALID_REF', `${oid} is not a commit.`, { details: { rev: oid } });
    }
    throw new GitEditError('INVALID_REF', `${oid} is not a commit.`);
  }

  async function readCommit(oid: string) {
    return (await iso.readCommit({ ...base, oid })).commit;
  }

  /** `rev` with git's suffixes: `~n`, `^`, `^n`, `^{commit}`, `^{tree}`, `^{}`. */
  async function resolve(rev: string): Promise<Oid> {
    const parsed = splitRevision(rev.trim());
    if (!parsed) throw new GitEditError('INVALID_REF', `"${rev}" is not a revision.`, { details: { rev } });
    let oid = await resolveName(parsed.name);
    const suffixes = parsed.suffixes;
    for (const s of suffixes) {
      if (s === '^{tree}') {
        oid = (await readCommit(await peelToCommit(oid))).tree;
      } else if (s === '^{commit}' || s === '^{}') {
        oid = await peelToCommit(oid);
      } else if (s.startsWith('~')) {
        const n = s === '~' ? 1 : Number(s.slice(1));
        for (let i = 0; i < n; i++) {
          const p = (await readCommit(await peelToCommit(oid))).parent[0];
          if (!p) throw new GitEditError('INVALID_REF', `"${rev}" goes past the first commit.`, { details: { rev } });
          oid = p;
        }
      } else {
        const n = s === '^' ? 1 : Number(s.slice(1));
        if (n === 0) {
          oid = await peelToCommit(oid);
          continue;
        }
        const p = (await readCommit(await peelToCommit(oid))).parent[n - 1];
        if (!p) throw new GitEditError('INVALID_REF', `"${rev}" has no such parent.`, { details: { rev } });
        oid = p;
      }
    }
    return oid;
  }

  /** Every file under `pathspec` in a commit's tree (or a tree's), by path. */
  async function flatten(treeish: string, pathspec?: readonly string[]): Promise<Map<string, TreeEntry>> {
    const out = new Map<string, TreeEntry>();
    const { type, object } = await iso.readObject({ ...base, oid: treeish, format: 'parsed' });
    let tree = treeish;
    if (type === 'commit') tree = (object as { tree: string }).tree;
    else if (type === 'tag') tree = (await readCommit(await peelToCommit(treeish))).tree;
    const walk = async (oid: string, prefix: string) => {
      const { tree: entries } = await iso.readTree({ ...base, oid });
      for (const e of checkedTreeEntries(entries, oid)) {
        const path = prefix === '' ? e.path : `${prefix}/${e.path}`;
        if (e.type === 'tree') {
          if (folderMayMatch(path, pathspec)) await walk(e.oid, path);
        } else if (underPathspec(path, pathspec)) out.set(path, { oid: e.oid, mode: e.mode });
      }
    };
    await walk(tree, '');
    return out;
  }

  /** The files of a side of a diff: a revision, the index (`:`) or the worktree (`@worktree`). */
  async function filesOf(side: string, pathspec?: readonly string[]): Promise<Map<string, TreeEntry>> {
    if (side !== INDEX_REV && side !== WORKTREE_REV) return flatten(await resolve(side), pathspec);
    const out = new Map<string, TreeEntry>();
    for (const e of await readIndex()) if (e.stage === 0 && underPathspec(e.path, pathspec)) out.set(e.path, { oid: e.oid, mode: e.mode });
    if (side === INDEX_REV) return out;
    for (const s of await webStatus({ fs, dir: DIR, gitdir: GITDIR, cache, execBit: false })) {
      if (!underPathspec(s.path, pathspec) || s.kind === 'ignored') continue;
      if (s.origPath) out.delete(s.origPath);
      if (s.worktree === 'deleted') {
        out.delete(s.path);
        continue;
      }
      if (s.kind === 'untracked' || s.worktree !== 'unmodified') {
        if (s.nestedRepository) continue;
        const bytes = await fs.promises.readFile(`/${s.path}`);
        const { oid } = await iso.hashBlob({ object: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes });
        out.set(s.path, { oid, mode: out.get(s.path)?.mode ?? '100644', worktree: true });
      }
    }
    return out;
  }

  const readStoredBlob = (oid: string, signal?: AbortSignal) => readBlobByOid(oid, signal);

  /** A blob; missing, it is downloaded first when `fetch` (otherwise, or still missing: `NOT_FOUND`). */
  async function readBlobByOid(oid: string, signal?: AbortSignal, fetch = true): Promise<Uint8Array> {
    try {
      return (await iso.readBlob({ ...base, oid })).blob;
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
    if (fetch && o.fetchMissing) {
      await o.fetchMissing([oid], signal);
      try {
        return (await iso.readBlob({ ...base, oid })).blob;
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    throw new GitEditError('NOT_FOUND', 'This version of the file is not in the browser yet. Connect to the internet to download it.', {
      retryable: true,
      details: { reason: 'not-downloaded', oid },
    });
  }

  /** The new side's blob id as git reports it: none for a changed worktree file. */
  const newOid = (e: TreeEntry): { newOid?: string } => (e.worktree ? {} : { newOid: e.oid });

  async function diffMaps(
    a: Map<string, TreeEntry>,
    b: Map<string, TreeEntry>,
    renames: boolean,
    signal?: AbortSignal,
    made?: ReadonlyMap<string, Uint8Array>,
  ): Promise<FileChange[]> {
    const readBlobByOid = (oid: string, sig?: AbortSignal) => {
      const own = made?.get(oid);
      return own ? Promise.resolve(own) : readStoredBlob(oid, sig);
    };
    const changes: FileChange[] = [];
    const deleted: RenameCandidate[] = [];
    const added: RenameCandidate[] = [];
    for (const [path, x] of a) {
      const y = b.get(path);
      if (!y) {
        deleted.push({ path: path as RelPath, oid: x.oid, mode: x.mode, read: () => readBlobByOid(x.oid, signal) });
        continue;
      }
      if (x.oid === y.oid && x.mode === y.mode) continue;
      const typeChanged = (x.mode === '120000') !== (y.mode === '120000') || (x.mode === '160000') !== (y.mode === '160000');
      changes.push({ status: typeChanged ? 'T' : 'M', path: path as RelPath, oldOid: x.oid, ...newOid(y), oldMode: x.mode, newMode: y.mode });
    }
    for (const [path, y] of b) if (!a.has(path)) added.push({ path: path as RelPath, oid: y.oid, mode: y.mode, read: () => readBlobByOid(y.oid, signal) });
    let paired = new Set<string>();
    if (renames && deleted.length > 0 && added.length > 0) {
      try {
        const r = await detectRenames(deleted, added, { cache: renameCache });
        for (const p of r.pairs) {
          const from = a.get(p.from)!;
          const to = b.get(p.to)!;
          changes.push({
            status: 'R',
            path: p.to,
            oldPath: p.from,
            similarity: p.similarity,
            oldOid: from.oid,
            ...newOid(to),
            oldMode: from.mode,
            newMode: to.mode,
          });
          paired.add(p.from).add(p.to);
        }
      } catch (e) {
        // Offline with blobs missing: no inexact renames; the files show as deleted and added.
        if (!(e instanceof GitEditError && e.code === 'NOT_FOUND')) throw e;
        paired = new Set();
        for (let i = changes.length - 1; i >= 0; i--) if (changes[i]!.status === 'R') changes.splice(i, 1);
      }
    }
    for (const d of deleted) if (!paired.has(d.path)) changes.push({ status: 'D', path: d.path, oldOid: d.oid, oldMode: d.mode });
    for (const x of added) if (!paired.has(x.path)) changes.push({ status: 'A', path: x.path, ...newOid(b.get(x.path)!), newMode: x.mode });
    return changes.sort((p, q) => comparePathBytes(p.path, q.path));
  }

  async function diffTrees(
    a: string,
    b: string,
    opts: { pathspec?: readonly RelPath[]; renames?: boolean; numstat?: boolean; signal?: AbortSignal } = {},
  ): Promise<FileChange[]> {
    const [x, y] = await Promise.all([filesOf(a, opts.pathspec), filesOf(b, opts.pathspec)]);
    const changes = await diffMaps(x, y, opts.renames === true, opts.signal);
    return opts.numstat ? withLineCounts(changes, y, opts.signal) : changes;
  }

  /**
   * git's `--numstat` for each change: lines added and removed (`binary` when either version is binary). A version that
   * is not in the browser and cannot be downloaded (offline) leaves that change without counts.
   */
  async function withLineCounts(changes: readonly FileChange[], next: Map<string, TreeEntry>, signal?: AbortSignal): Promise<FileChange[]> {
    const read = async (oid: string | undefined, path: string | null): Promise<Uint8Array | null> => {
      if (path !== null) {
        const b = await fs.promises.readFile(`/${path}`).catch(() => null);
        return b === null ? null : typeof b === 'string' ? new TextEncoder().encode(b) : b;
      }
      return oid
        ? readBlobByOid(oid, signal).catch((e: unknown) => (e instanceof GitEditError && e.code === 'NOT_FOUND' ? null : Promise.reject(e)))
        : new Uint8Array();
    };
    const regular = (mode: string | undefined) => mode === undefined || mode === '100644' || mode === '100755' || mode === '120000';
    const out: FileChange[] = [];
    for (const c of changes) {
      if (!regular(c.oldMode) || !regular(c.newMode)) {
        out.push(c);
        continue;
      }
      const before = c.status === 'A' ? new Uint8Array() : await read(c.oldOid, null);
      const after = c.status === 'D' ? new Uint8Array() : await read(c.newOid, next.get(c.path)?.worktree ? c.path : null);
      if (before === null || after === null) out.push(c);
      else if (looksBinary(before) || looksBinary(after)) out.push({ ...c, additions: 0, deletions: 0, binary: true });
      else out.push({ ...c, ...lineStat(before, after) });
    }
    return out;
  }

  async function commitInfo(oid: string, c?: Awaited<ReturnType<typeof readCommit>>): Promise<CommitInfo> {
    const commit = c ?? (await readCommit(oid));
    const { subject, body } = splitMessage(commit.message);
    return { oid, parents: commit.parent, subject, body, author: person(commit.author), committer: person(commit.committer) };
  }

  /** Every commit reachable from `starts` (for `a..b` ranges). */
  async function reachable(starts: readonly string[]): Promise<Set<string>> {
    const seen = new Set<string>();
    const stack = [...starts];
    while (stack.length > 0) {
      const oid = stack.pop()!;
      if (seen.has(oid)) continue;
      seen.add(oid);
      for (const p of (await readCommit(oid)).parent) if (!seen.has(p)) stack.push(p);
    }
    return seen;
  }

  async function pathOids(commit: string, paths: readonly string[]): Promise<string> {
    const files = await flatten(commit, paths);
    return [...files].map(([p, e]) => `${p}:${e.oid}`).join('\n');
  }

  /**
   * The rename that made `path` of `after` from a file of `before` (git's `--follow`: only the followed file is a
   * destination, every file `after` no longer has is a source), or `null`. Offline with blobs missing, only exact renames.
   */
  async function renameSourceOf(path: string, before: Map<string, TreeEntry>, after: Map<string, TreeEntry>, signal?: AbortSignal): Promise<FileChange | null> {
    const target = after.get(path);
    if (!target || before.has(path)) return null;
    const gone = new Map<string, TreeEntry>();
    for (const [p, e] of before) if (!after.has(p)) gone.set(p, e);
    if (gone.size === 0) return null;
    const changes = await diffMaps(gone, new Map([[path, target]]), true, signal);
    return changes.find((x) => x.status === 'R' && x.path === path) ?? null;
  }

  async function log(opts: Omit<LogOptions, 'signal'> & { signal?: AbortSignal }): Promise<Page<CommitInfo>> {
    const skip = opts.cursor ? Number(opts.cursor) : 0;
    if (!Number.isInteger(skip) || skip < 0) throw new GitEditError('INVALID_ARGUMENT', 'The log cursor is not valid.');
    const limit = opts.limit ?? 100;
    let starts: string[] = [];
    let exclude = new Set<string>();
    if (opts.allRefs) {
      const refs = new Set<string>();
      for (const b of await iso.listBranches({ ...base })) refs.add(await resolveName(`refs/heads/${b}`));
      for (const b of await iso.listBranches({ ...base, remote: 'origin' }).catch(() => [] as string[]))
        if (b !== 'HEAD') refs.add(await resolveName(`refs/remotes/origin/${b}`));
      for (const t of await iso.listTags({ ...base })) refs.add(await peelToCommit(await resolveName(`refs/tags/${t}`)).catch(() => ''));
      const head = await resolveName('HEAD').catch(() => null);
      if (head) refs.add(head);
      refs.delete('');
      starts = [...refs];
    } else {
      const rev = opts.rev ?? 'HEAD';
      const dots = rev.indexOf('..');
      if (dots >= 0) {
        exclude = await reachable([await peelToCommit(await resolve(rev.slice(0, dots) || 'HEAD'))]);
        starts = [await peelToCommit(await resolve(rev.slice(dots + 2) || 'HEAD'))];
      } else {
        try {
          starts = [await peelToCommit(await resolve(rev))];
        } catch (e) {
          // An unborn branch has no history.
          if (rev === 'HEAD' && e instanceof GitEditError && e.code === 'INVALID_REF') return { items: [], cursor: null };
          throw e;
        }
      }
    }
    if (opts.follow && (!opts.paths || opts.paths.length !== 1)) throw new GitEditError('INVALID_ARGUMENT', 'Following renames needs exactly one path.');
    if (opts.follow && opts.allRefs) throw new GitEditError('INVALID_ARGUMENT', 'Following renames needs one start revision.');
    // `--follow`: the one path as it is called at the commit being walked; a commit that adds it under a name another
    // file had in its first parent (a rename, git's `-M`) switches the walk to that name for the older commits. Like
    // git, the switch holds for the rest of the walk. A move staged but not committed yet is followed from its name at
    // `HEAD`, as the CLI engine does.
    let followed: string | null = null;
    if (opts.follow) {
      followed = opts.paths![0]!;
      if ((opts.rev ?? 'HEAD') === 'HEAD') {
        const [head, index] = await Promise.all([filesOf('HEAD').catch(() => null), filesOf(INDEX_REV)]);
        if (head) followed = (await renameSourceOf(followed, head, index, opts.signal))?.oldPath ?? followed;
      }
    }
    let paths: readonly string[] | null = followed !== null ? [followed] : opts.paths && opts.paths.length > 0 ? opts.paths : null;
    const grep = opts.grep ? opts.grep.toLowerCase() : null;
    // Newest first by committer date (git's default order; `--date-order` keeps children before parents too).
    const queue: { oid: string; time: number; commit: Awaited<ReturnType<typeof readCommit>> }[] = [];
    const queued = new Set<string>();
    const push = async (oid: string) => {
      if (queued.has(oid) || exclude.has(oid)) return;
      queued.add(oid);
      const commit = await readCommit(oid);
      queue.push({ oid, time: commit.committer.timestamp, commit });
      queue.sort((x, y) => y.time - x.time);
    };
    for (const s of starts) await push(s);
    const items: CommitInfo[] = [];
    let matched = 0;
    while (queue.length > 0) {
      if (opts.signal?.aborted) throw new GitEditError('CANCELLED', 'The history was not read.');
      const { oid, commit } = queue.shift()!;
      let show = true;
      let follow = commit.parent;
      let renamed: FileChange | null = null;
      const at = followed;
      if (paths) {
        // git's default history simplification: a commit is shown when the paths differ from every parent; history
        // follows the first parent they are the same in.
        const mine = await pathOids(oid, paths);
        if (commit.parent.length === 0) show = mine !== '';
        else {
          let same: string | null = null;
          for (const p of commit.parent) {
            if ((await pathOids(p, paths)) === mine) {
              same = p;
              break;
            }
          }
          show = same === null;
          if (same !== null) follow = [same];
        }
        // The followed file is new here: was it renamed from a file of the first parent?
        const parent = commit.parent[0];
        if (followed !== null && show && parent && mine !== '' && (await pathOids(parent, [followed])) === '') {
          renamed = await renameSourceOf(followed, await flatten(parent), await flatten(oid), opts.signal);
          if (renamed?.oldPath) {
            followed = renamed.oldPath;
            paths = [followed];
          }
        }
      }
      if (show && grep !== null && !commit.message.toLowerCase().includes(grep)) show = false;
      for (const p of follow) await push(p);
      if (!show) continue;
      if (matched++ < skip) continue;
      const info = await commitInfo(oid, commit);
      let withChanges: CommitInfo = info;
      if (opts.nameStatus) {
        if (renamed) withChanges = { ...info, changes: [renamed] };
        else {
          const parent = commit.parent[0];
          const scope = at !== null ? [at] : (paths ?? undefined);
          const before = parent ? await flatten(parent, scope) : new Map<string, TreeEntry>();
          withChanges = { ...info, changes: await diffMaps(before, await flatten(oid, scope), false) };
        }
      }
      if (at !== null) withChanges = { ...withChanges, pathAtCommit: at as RelPath };
      items.push(withChanges);
      if (items.length === limit) return { items, cursor: queue.length > 0 ? String(skip + limit) : null };
    }
    return { items, cursor: null };
  }

  async function upstreamOf(branch: string): Promise<UpstreamState | null> {
    const remote = await config(`branch.${branch}.remote`);
    const merge = await config(`branch.${branch}.merge`);
    if (!remote || !merge || remote === '.') return null;
    // An address in place of a remote's name (`git push -u https://user:token@host/… main` writes it there): no
    // remote-tracking branch belongs to it, and git names no upstream for such a branch either. The address would
    // reach the page with whatever user name and password it holds (review of the round 3 fixes).
    if (!(await iso.listRemotes({ ...base })).some((r) => r.remote === remote)) return null;
    const short = merge.replace(/^refs\/heads\//, '');
    const name = `${remote}/${short}`;
    let theirs: string;
    try {
      theirs = await iso.resolveRef({ ...base, ref: `refs/remotes/${remote}/${short}` });
    } catch (e) {
      if (!isNotFound(e)) throw e;
      return { name, remote, ahead: 0, behind: 0, gone: true };
    }
    const ours = await iso.resolveRef({ ...base, ref: `refs/heads/${branch}` });
    if (ours === theirs) return { name, remote, ahead: 0, behind: 0, gone: false };
    const [a, b] = await Promise.all([reachable([ours]), reachable([theirs])]);
    let ahead = 0;
    let behind = 0;
    for (const x of a) if (!b.has(x)) ahead++;
    for (const x of b) if (!a.has(x)) behind++;
    return { name, remote, ahead, behind, gone: false };
  }

  async function headState(): Promise<{ oid: string | null; branch: string | null; detached: boolean }> {
    const branch = (await iso.currentBranch({ ...base, fullname: false, test: false }).catch(() => undefined)) ?? null;
    const oid = await iso.resolveRef({ ...base, ref: 'HEAD' }).catch(() => null);
    return { oid, branch, detached: branch === null };
  }

  /** Commits reachable from `y` but not from `x`. */
  async function countCommitsOf(x: string, y: string): Promise<number> {
    const [a, b] = await Promise.all([reachable([x]), reachable([y])]);
    let n = 0;
    for (const c of b) if (!a.has(c)) n++;
    return n;
  }

  const store = { fs, cache };
  const own = o.ownOperations !== false;
  const operation = () => readOperation(store, { own });

  return {
    operation,
    async conflicts() {
      return conflictsOf(store, await readIndex(), await operation());
    },
    stashes: () => readStashes(store),
    async mergeTree(oursRev, theirsRev) {
      const [ours, theirs] = await Promise.all([resolve(oursRev).then(peelToCommit), resolve(theirsRev).then(peelToCommit)]);
      const [mb] = (await iso.findMergeBase({ ...base, oids: [ours, theirs] })) as string[];
      const incoming = await countCommitsOf(ours, theirs);
      const style = ['diff3', 'zdiff3'].includes((await config('merge.conflictStyle'))?.toLowerCase() ?? '') ? 'diff3' : 'merge';
      const [mbTree, oursTree, theirsTree] = await Promise.all([
        mb ? readCommit(mb).then((c) => c.tree) : null,
        readCommit(ours).then((c) => c.tree),
        readCommit(theirs).then((c) => c.tree),
      ]);
      const r = await mergeTreesFull(
        {
          store,
          labels: { ours: oursRev, theirs: theirsRev, ...(mb ? { base: mb.slice(0, 7) } : {}) },
          style,
          ...(o.fetchMissing ? { fetchMissing: (oids: readonly string[]) => o.fetchMissing!(oids) } : {}),
        },
        mbTree,
        oursTree,
        theirsTree,
      );
      const conflictSet = new Set<string>(r.conflicts.map((c) => c.path));
      let changes: FileChange[] = [];
      if (incoming > 0) {
        const after = new Map<string, TreeEntry>();
        for (const [p, f] of r.files) after.set(p, f);
        const all = await diffMaps(await flatten(oursTree), after, true, undefined, r.blobs);
        changes = all.filter((c) => !conflictSet.has(c.path) && !(c.oldPath && conflictSet.has(c.oldPath)));
      }
      return {
        clean: r.conflicts.length === 0,
        // The merged tree is not written in the browser (nothing here is changed by a preview).
        treeOid: null,
        mergeBase: mb ?? null,
        changes,
        conflicts: r.conflicts.map((c) => ({ path: c.path, kind: c.kind, ...(c.hunks !== undefined ? { hunks: c.hunks } : {}) })),
        messages: r.messages,
        incomingCommits: incoming,
      };
    },
    async snapshot() {
      const head = await headState();
      const upstream = head.branch && head.oid ? await upstreamOf(head.branch) : null;
      const [indexTime, fetchTime, cloneTime, shallow] = await Promise.all([
        mtimeOf(`${GITDIR}/index`),
        mtimeOf(`${GITDIR}/FETCH_HEAD`),
        mtimeOf(`${GITDIR}/refs/remotes/origin/HEAD`),
        mtimeOf(`${GITDIR}/shallow`),
      ]);
      return {
        location: o.location,
        head,
        upstream,
        operation: await operation(),
        locks: [],
        isShallow: shallow !== null,
        lastFetchedAt: fetchTime ?? cloneTime,
        fingerprint: [
          head.oid ?? '',
          head.branch ?? '',
          indexTime ?? '',
          upstream ? `${upstream.ahead}/${upstream.behind}` : '',
          fetchTime ?? '',
          await operationFingerprint(store),
        ].join('|'),
      };
    },
    async status(opts = {}) {
      const all = await webStatus({ fs, dir: DIR, gitdir: GITDIR, cache, renameCache, execBit: false, ...(opts.paths ? { paths: opts.paths } : {}) });
      return opts.pathspec && opts.pathspec.length > 0
        ? all.filter((e) => underPathspec(e.path, opts.pathspec) || (e.origPath !== undefined && underPathspec(e.origPath, opts.pathspec)))
        : all;
    },
    async indexEntries(opts) {
      const start = opts.cursor ? Number(opts.cursor) : 0;
      if (!Number.isInteger(start) || start < 0) throw new GitEditError('INVALID_ARGUMENT', 'The index cursor is not valid.');
      const limit = opts.limit ?? 5000;
      const all = (await readIndex()).filter((e) => underPathspec(e.path, opts.prefix ? [opts.prefix] : undefined));
      const page = all.slice(start, start + limit).map((e) => ({ path: e.path, oid: e.oid, mode: e.mode, stage: e.stage }));
      return { entries: page, cursor: start + limit < all.length ? String(start + limit) : null };
    },
    resolve: async (rev) => {
      if (rev === INDEX_REV || rev === WORKTREE_REV) throw new GitEditError('INVALID_REF', `"${rev}" is not a commit.`, { details: { rev } });
      return resolve(rev);
    },
    async readBlob(rev, path) {
      let oid: string | undefined;
      if (rev === INDEX_REV) oid = (await readIndex()).find((e) => e.stage === 0 && e.path === path)?.oid;
      else if (rev === WORKTREE_REV) {
        const bytes = await fs.promises.readFile(`/${path}`).catch(() => null);
        if (bytes === null) throw new GitEditError('NOT_FOUND', `${path} is not in the working tree.`, { details: { path } });
        const b = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
        return { oid: (await iso.hashBlob({ object: b })).oid, bytes: b };
      } else oid = (await flatten(await resolve(rev), [path])).get(path)?.oid;
      if (!oid) throw new GitEditError('NOT_FOUND', `${path} is not in ${rev === INDEX_REV ? 'the index' : rev}.`, { details: { rev, path } });
      return { oid, bytes: await readBlobByOid(oid) };
    },
    async readBlobs(oids, signal) {
      const missing: string[] = [];
      for (const oid of oids) if (!(await hasObject(oid))) missing.push(oid);
      // One download for all of them; what it could not get is NOT_FOUND (no second try per blob).
      if (missing.length > 0 && o.fetchMissing) await o.fetchMissing(missing, signal).catch(() => {});
      const out: [Oid, Uint8Array][] = [];
      for (const oid of oids) out.push([oid, await readBlobByOid(oid, signal, false)]);
      return out;
    },
    log,
    diffTrees,
    async mergeBase(a, b) {
      const [x, y] = await Promise.all([resolve(a).then(peelToCommit), resolve(b).then(peelToCommit)]);
      const bases = await iso.findMergeBase({ ...base, oids: [x, y] });
      return (bases[0] as string | undefined) ?? null;
    },
    async countCommits(from, to) {
      const [x, y] = await Promise.all([resolve(from).then(peelToCommit), resolve(to).then(peelToCommit)]);
      return countCommitsOf(x, y);
    },
    async branches(opts = {}) {
      const head = await headState();
      const out: BranchInfo[] = [];
      const last = async (oid: string) => {
        const c = await readCommit(oid);
        return { date: isoDate(c.committer.timestamp, c.committer.timezoneOffset), authorName: c.author.name, subject: splitMessage(c.message).subject };
      };
      for (const name of await iso.listBranches({ ...base })) {
        const oid = await iso.resolveRef({ ...base, ref: `refs/heads/${name}` });
        const upstream = await upstreamOf(name);
        out.push({
          name,
          ref: `refs/heads/${name}`,
          kind: 'local',
          isCurrent: head.branch === name,
          oid,
          ...(upstream ? { upstream } : {}),
          lastCommit: await last(oid),
        });
      }
      if (opts.includeRemote) {
        for (const remote of await iso.listRemotes({ ...base })) {
          for (const name of await iso.listBranches({ ...base, remote: remote.remote })) {
            if (name === 'HEAD') continue;
            const oid = await iso.resolveRef({ ...base, ref: `refs/remotes/${remote.remote}/${name}` });
            out.push({
              name: `${remote.remote}/${name}`,
              ref: `refs/remotes/${remote.remote}/${name}`,
              kind: 'remote',
              isCurrent: false,
              oid,
              remote: remote.remote,
              lastCommit: await last(oid),
            });
          }
        }
      }
      return out.sort((a, b) => (a.kind === b.kind ? comparePathBytes(a.ref, b.ref) : a.kind === 'local' ? -1 : 1));
    },
    async tags() {
      const out: TagInfo[] = [];
      for (const name of await iso.listTags({ ...base })) {
        const oid = await iso.resolveRef({ ...base, ref: `refs/tags/${name}` });
        const { type, object } = await iso.readObject({ ...base, oid, format: 'parsed' });
        const target = await peelToCommit(oid);
        const c = await readCommit(target);
        const tagger = type === 'tag' ? (object as { tagger?: { timestamp: number; timezoneOffset: number } }).tagger : undefined;
        out.push({
          name,
          oid,
          target,
          annotated: type === 'tag',
          date: tagger ? isoDate(tagger.timestamp, tagger.timezoneOffset) : isoDate(c.committer.timestamp, c.committer.timezoneOffset),
        });
      }
      return out;
    },
    async remotes() {
      const out: { name: string; fetchUrl: string; pushUrl: string }[] = [];
      for (const r of await iso.listRemotes({ ...base }))
        out.push({ name: r.remote, fetchUrl: r.url, pushUrl: (await config(`remote.${r.remote}.pushurl`)) ?? r.url });
      return out;
    },
    remoteUrl: async (remote = 'origin') => config(`remote.${remote}.url`),
    config,
    async identity() {
      const rebase = await config('pull.rebase');
      const ff = await config('pull.ff');
      return {
        name: await config('user.name'),
        email: await config('user.email'),
        commitTemplate: null,
        signing: { enabled: false, format: null },
        pullStrategy: rebase === 'true' ? 'rebase' : rebase === 'false' ? 'merge' : ff === 'only' ? 'ff-only' : null,
        hooks: [],
      };
    },
  };
}
