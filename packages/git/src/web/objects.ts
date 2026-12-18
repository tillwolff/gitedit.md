/**
 * Object-level helpers of the web engine's writes (D-12, IMPLEMENTATION 3.7 "Commit", "Push"): trees built from the
 * index that rewrite only the folders that changed (the "spine"), tree diffs that descend only into folders whose ids
 * differ, and the commits one set of tips has that another lacks (git's painting walk by commit date). They work on
 * a sparse partial clone: trees and commits are all there, blobs only for the files the app checked out, so nothing
 * here reads a blob.
 */
import * as iso from 'isomorphic-git';
import { GitEditError, type RelPath } from '@gitedit/platform';
import type { IsoGitFs } from './fs';

export const DIR = '/';
export const GITDIR = '/.git';

/** A repository as the helpers see it: isomorphic-git's file system client and its object cache. */
export interface ObjectStore {
  readonly fs: IsoGitFs;
  readonly cache: object;
}

/** A file in a tree: its blob (or, for a submodule, commit) id and git mode (`100644`, `100755`, `120000`, `160000`). */
export interface TreeFile {
  readonly oid: string;
  readonly mode: string;
}

export const ZERO_OID = '0000000000000000000000000000000000000000';
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const enc = new TextEncoder();

export const isNotFound = (e: unknown) => e instanceof iso.Errors.NotFoundError || (e as { code?: unknown } | null)?.code === 'NotFoundError';

/** Hex SHA-1 of `data` (WebCrypto: browsers, workers and Node 22). */
export async function sha1Hex(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', data as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The id git gives an object of `type` with `content` (`<type> <size>\0<content>`). */
export async function objectId(type: 'blob' | 'tree' | 'commit', content: Uint8Array): Promise<string> {
  const header = enc.encode(`${type} ${content.length}\0`);
  const all = new Uint8Array(header.length + content.length);
  all.set(header);
  all.set(content, header.length);
  return sha1Hex(all);
}

/** Whether the repository has the object (loose or in a pack). */
export async function hasObject(s: ObjectStore, oid: string): Promise<boolean> {
  try {
    await iso.readObject({ fs: s.fs, dir: DIR, gitdir: GITDIR, cache: s.cache, oid, format: 'deflated' });
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

export async function readCommit(s: ObjectStore, oid: string): Promise<iso.CommitObject> {
  return (await iso.readCommit({ fs: s.fs, dir: DIR, gitdir: GITDIR, cache: s.cache, oid })).commit;
}

/**
 * A tree's entries as isomorphic-git read them, refused when one has an empty name (round 3 review, R3-11). git
 * refuses such a tree ("empty filename in tree entry") and no git program writes one, but isomorphic-git's check of
 * entry names lets it through. Joined into a path, the entry stands for another file: `docs//x.md` is read, written
 * and deleted as `docs/x.md`, and an empty name at the root is the root itself. A commit from a git host could so
 * change or delete a file it does not name, past the check for uncommitted changes. Every walk over a tree's entries
 * that reads a version or leads to a write goes through here (the status and the index's modes walk with
 * isomorphic-git's own walker: they follow HEAD, which no clone, switch or pull sets to such a commit).
 */
export function checkedTreeEntries<T extends { readonly path: string }>(entries: T[], oid: string): T[] {
  if (entries.some((e) => e.path === ''))
    throw new GitEditError('GIT_FAILED', 'This commit has a file or folder with an empty name, which git does not allow. It cannot be used here.', {
      details: { reason: 'empty-tree-name', tree: oid },
    });
  return entries;
}

/** The entries of a tree object; `null` (no tree) has none. */
export async function readTreeEntries(s: ObjectStore, oid: string | null): Promise<iso.TreeEntry[]> {
  if (oid === null || oid === EMPTY_TREE) return [];
  return checkedTreeEntries((await iso.readTree({ fs: s.fs, dir: DIR, gitdir: GITDIR, cache: s.cache, oid })).tree, oid);
}

/** The tree of a commit, or `null` for none (an unborn branch). */
export async function treeOf(s: ObjectStore, commit: string | null): Promise<string | null> {
  return commit === null ? null : (await readCommit(s, commit)).tree;
}

/** Every file under a tree, by path (`prefix` before each). */
export async function flatTree(s: ObjectStore, tree: string | null, prefix = ''): Promise<Map<RelPath, TreeFile>> {
  const out = new Map<RelPath, TreeFile>();
  const walk = async (oid: string | null, at: string): Promise<void> => {
    for (const e of await readTreeEntries(s, oid)) {
      const path = at === '' ? e.path : `${at}/${e.path}`;
      if (e.type === 'tree') await walk(e.oid, path);
      else out.set(path as RelPath, { oid: e.oid, mode: e.mode });
    }
  };
  await walk(tree, prefix);
  return out;
}

/** One file that differs between two trees: absent on a side where it does not exist. */
export interface TreeChange {
  readonly path: RelPath;
  readonly a?: TreeFile;
  readonly b?: TreeFile;
}

/**
 * The files that differ between trees `a` and `b` (`null`: an empty tree), reading only folders whose ids differ: on a
 * commit of a few pages in a 5,000-page repository it reads the few folders on their paths, not the whole tree.
 */
export async function diffTreeIds(s: ObjectStore, a: string | null, b: string | null): Promise<TreeChange[]> {
  const out: TreeChange[] = [];
  const walk = async (x: string | null, y: string | null, at: string): Promise<void> => {
    if (x === y) return;
    const [xs, ys] = await Promise.all([readTreeEntries(s, x), readTreeEntries(s, y)]);
    const ym = new Map(ys.map((e) => [e.path, e]));
    const seen = new Set<string>();
    for (const e of xs) {
      seen.add(e.path);
      const path = at === '' ? e.path : `${at}/${e.path}`;
      const f = ym.get(e.path);
      if (e.type === 'tree') {
        if (f?.type === 'tree') await walk(e.oid, f.oid, path);
        else {
          await walk(e.oid, null, path);
          if (f) out.push({ path: path as RelPath, b: { oid: f.oid, mode: f.mode } });
        }
      } else if (!f) out.push({ path: path as RelPath, a: { oid: e.oid, mode: e.mode } });
      else if (f.type === 'tree') {
        out.push({ path: path as RelPath, a: { oid: e.oid, mode: e.mode } });
        await walk(null, f.oid, path);
      } else if (f.oid !== e.oid || f.mode !== e.mode) out.push({ path: path as RelPath, a: { oid: e.oid, mode: e.mode }, b: { oid: f.oid, mode: f.mode } });
    }
    for (const f of ys) {
      if (seen.has(f.path)) continue;
      const path = at === '' ? f.path : `${at}/${f.path}`;
      if (f.type === 'tree') await walk(null, f.oid, path);
      else out.push({ path: path as RelPath, b: { oid: f.oid, mode: f.mode } });
    }
  };
  await walk(a, b, '');
  return out;
}

/** Every tree and file id under `b` that is not under `a` at the same place (what a push of `b` over `a` sends). */
export async function newObjectsOfTree(s: ObjectStore, a: string | null, b: string, out: { trees: Set<string>; blobs: Set<string> }): Promise<void> {
  const walk = async (x: string | null, y: string): Promise<void> => {
    if (x === y || out.trees.has(y)) return;
    out.trees.add(y);
    const xm = new Map((await readTreeEntries(s, x)).map((e) => [e.path, e]));
    for (const e of await readTreeEntries(s, y)) {
      const old = xm.get(e.path);
      if (old && old.oid === e.oid) continue;
      if (e.type === 'tree') await walk(old?.type === 'tree' ? old.oid : null, e.oid);
      else if (e.type === 'blob') out.blobs.add(e.oid);
      // a submodule's commit is not in this repository
    }
  };
  await walk(a, b);
}

/** git's tree order: names compared as bytes, a folder as if its name ended in `/`. */
function treeOrder(a: { name: Uint8Array; tree: boolean }, b: { name: Uint8Array; tree: boolean }): number {
  const n = Math.min(a.name.length, b.name.length);
  for (let i = 0; i < n; i++) if (a.name[i] !== b.name[i]) return a.name[i]! - b.name[i]!;
  const ca = a.name.length > n ? a.name[n]! : a.tree ? 47 : 0;
  const cb = b.name.length > n ? b.name[n]! : b.tree ? 47 : 0;
  return ca - cb;
}

/** A tree object's content from its entries (`<mode> <name>\0<20-byte id>`, in git's order). */
export function serializeTree(entries: readonly { name: string; mode: string; oid: string }[]): Uint8Array {
  const items = entries.map((e) => ({ ...e, bytes: enc.encode(e.name), tree: e.mode === '40000' || e.mode === '040000' }));
  items.sort((x, y) => treeOrder({ name: x.bytes, tree: x.tree }, { name: y.bytes, tree: y.tree }));
  const parts: Uint8Array[] = [];
  let size = 0;
  for (const e of items) {
    const head = enc.encode(`${e.tree ? '40000' : e.mode} `);
    const part = new Uint8Array(head.length + e.bytes.length + 1 + 20);
    part.set(head);
    part.set(e.bytes, head.length);
    for (let i = 0; i < 20; i++) part[head.length + e.bytes.length + 1 + i] = parseInt(e.oid.slice(i * 2, i * 2 + 2), 16);
    parts.push(part);
    size += part.length;
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

interface Folder {
  readonly files: Map<string, TreeFile>;
  readonly folders: Map<string, Folder>;
}

/**
 * Writes the trees for `files` (every file of the new tree, by path) and returns the root tree's id. Folders whose
 * tree comes out the same as in `base` (the parent commit's tree) are not written again: a commit of one page writes
 * the trees on its path up to the root (IMPLEMENTATION 3.7, "rewrite the spine trees"), whatever the repository's size.
 * Files outside the sparse checkout are carried over by id; their blobs need not be here.
 */
export async function writeTreeOf(s: ObjectStore, files: ReadonlyMap<RelPath, TreeFile>, base: string | null): Promise<{ oid: string; written: number }> {
  const root: Folder = { files: new Map(), folders: new Map() };
  for (const [path, f] of files) {
    const parts = path.split('/');
    let at = root;
    for (const p of parts.slice(0, -1)) {
      let next = at.folders.get(p);
      if (!next) {
        next = { files: new Map(), folders: new Map() };
        at.folders.set(p, next);
      }
      at = next;
    }
    at.files.set(parts[parts.length - 1]!, f);
  }
  let written = 0;
  const build = async (folder: Folder, baseOid: string | null): Promise<string> => {
    const baseEntries = baseOid ? new Map((await readTreeEntries(s, baseOid)).map((e) => [e.path, e])) : null;
    const entries: { name: string; mode: string; oid: string }[] = [];
    for (const [name, f] of folder.files) entries.push({ name, mode: f.mode, oid: f.oid });
    for (const [name, sub] of folder.folders) {
      const b = baseEntries?.get(name);
      entries.push({ name, mode: '40000', oid: await build(sub, b?.type === 'tree' ? b.oid : null) });
    }
    const content = serializeTree(entries);
    const oid = await objectId('tree', content);
    if (oid === baseOid) return oid;
    if (!(await hasObject(s, oid))) {
      await iso.writeObject({ fs: s.fs, dir: DIR, gitdir: GITDIR, type: 'tree', object: content, format: 'content' });
      written++;
    }
    return oid;
  };
  return { oid: await build(root, base), written };
}

/**
 * `commits` (as {@link commitsBetween} gives them) oldest first, every parent before its children whatever the commit
 * dates say (a clock that was wrong on one machine); commits that do not depend on each other by commit date.
 */
export async function parentsFirst(s: ObjectStore, commits: readonly string[]): Promise<string[]> {
  const inSet = new Set(commits);
  const info = new Map<string, { parents: string[]; time: number; order: number }>();
  for (const [order, oid] of commits.entries()) {
    const c = await readCommit(s, oid);
    info.set(oid, { parents: c.parent.filter((p) => inSet.has(p)), time: c.committer.timestamp, order });
  }
  const children = new Map<string, string[]>();
  const waiting = new Map<string, number>();
  for (const [oid, i] of info) {
    waiting.set(oid, i.parents.length);
    for (const p of i.parents) children.set(p, [...(children.get(p) ?? []), oid]);
  }
  // Older first; among equal times, the one commitsBetween lists later (it lists newest first).
  const before = (a: string, b: string) => info.get(a)!.time - info.get(b)!.time || info.get(b)!.order - info.get(a)!.order;
  const ready = commits.filter((oid) => waiting.get(oid) === 0);
  const out: string[] = [];
  while (ready.length > 0) {
    ready.sort(before);
    const next = ready.shift()!;
    out.push(next);
    for (const child of children.get(next) ?? []) {
      const left = waiting.get(child)! - 1;
      waiting.set(child, left);
      if (left === 0) ready.push(child);
    }
  }
  return out;
}

/**
 * The commits reachable from `include` but from none of `exclude` (`git rev-list include --not exclude`), newest
 * first. git's painting walk: commits are visited by commit date, each marked with the sides that reach it, and the
 * walk stops once every commit left to visit is reachable from `exclude`, so it reads the recent history, not all of
 * it. An `exclude` tip this repository does not have is skipped.
 */
export async function commitsBetween(s: ObjectStore, include: readonly string[], exclude: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const INC = 1;
  const EXC = 2;
  const flags = new Map<string, number>();
  const info = new Map<string, { time: number; parents: readonly string[] }>();
  const queue: string[] = [];
  const load = async (oid: string): Promise<boolean> => {
    if (info.has(oid)) return true;
    try {
      const c = await readCommit(s, oid);
      info.set(oid, { time: c.committer.timestamp, parents: c.parent });
      return true;
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
  };
  const mark = async (oid: string, f: number) => {
    const before = flags.get(oid) ?? 0;
    if ((before | f) === before) return;
    if (!(await load(oid))) {
      if (f & INC) throw new GitEditError('NOT_FOUND', `Commit ${oid} is not in this repository.`, { details: { oid } });
      return;
    }
    flags.set(oid, before | f);
    queue.push(oid);
  };
  for (const x of exclude) await mark(x, EXC);
  for (const x of include) await mark(x, INC);
  // Visit the newest first. Once every commit left to visit is reachable from `exclude`, go on while one of them is
  // less than a day older than a commit still only reachable from `include`: commit dates can be skewed (a clock off,
  // a rebase that kept old dates), and such a commit may still reach it (git's own walk keeps a few commits of slop).
  const SLOP_SECONDS = 24 * 60 * 60;
  const pending = () => {
    let oldestOnlyIncluded = Infinity;
    for (const [oid, f] of flags) if (f === INC) oldestOnlyIncluded = Math.min(oldestOnlyIncluded, info.get(oid)!.time);
    if (oldestOnlyIncluded === Infinity) return false;
    return queue.some((q) => !((flags.get(q) ?? 0) & EXC) || info.get(q)!.time >= oldestOnlyIncluded - SLOP_SECONDS);
  };
  while (queue.length > 0 && pending()) {
    if (signal?.aborted) throw new GitEditError('CANCELLED', 'Stopped.');
    let best = 0;
    for (let i = 1; i < queue.length; i++) if (info.get(queue[i]!)!.time > info.get(queue[best]!)!.time) best = i;
    const oid = queue.splice(best, 1)[0]!;
    const f = flags.get(oid)!;
    for (const p of info.get(oid)!.parents) await mark(p, f);
  }
  return [...flags]
    .filter(([, f]) => f === INC)
    .map(([oid]) => oid)
    .sort((a, b) => info.get(b)!.time - info.get(a)!.time);
}

/** Whether `ancestor` is `oid` or one of its ancestors. */
export async function isAncestor(s: ObjectStore, ancestor: string, oid: string): Promise<boolean> {
  if (ancestor === oid) return true;
  if (!(await hasObject(s, ancestor))) return false;
  return (await commitsBetween(s, [ancestor], [oid])).length === 0;
}

/**
 * The repository's remotes (name and fetch address), for the reader and the writer alike. isomorphic-git lists every
 * `[remote …]` section of the settings, also the one without a name, where git keeps `remote.pushDefault`
 * (`git config remote.pushDefault origin`, the setting for working with a fork). That one is no remote: it has no
 * name and no branches, and asking for them failed the whole branch list of such a folder (P7 of the review of the
 * round 3 follow-up commits).
 */
export async function listRemotes(fs: IsoGitFs): Promise<{ remote: string; url: string }[]> {
  const all: { remote?: string; url: string }[] = await iso.listRemotes({ fs, dir: DIR, gitdir: GITDIR });
  return all.flatMap((r) => (typeof r.remote === 'string' && r.remote !== '' ? [{ remote: r.remote, url: r.url }] : []));
}

/** A ref's commit, or `null` when it does not exist. */
export async function refOid(s: ObjectStore, ref: string): Promise<string | null> {
  try {
    return await iso.resolveRef({ fs: s.fs, dir: DIR, gitdir: GITDIR, ref });
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}
