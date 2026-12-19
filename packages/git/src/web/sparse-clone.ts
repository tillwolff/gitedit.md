/**
 * The web engine's sparse partial clone (D-12, IMPLEMENTATION 3.7; the web plan's phase 2): a repository opened in the
 * browser holds the whole history of commits and folders, but only the files the app shows (pages, images, diagrams,
 * GitEdit's own settings), not the rest of the code. That keeps the download and the browser's storage small, and every
 * pack small enough to index in a tab (packages/git/web-git-parity.md: a 400 MB pack needs about 2.5 GB in Chromium).
 *
 * How (protocol version 2, {@link fetchPack}):
 * 1. `ls-refs`: the default branch (or `branch`) and its commit.
 * 2. `fetch` with `filter blob:none`: every commit and tree of that branch, no file contents.
 * 3. The files of the branch's last commit that `include` accepts, by blob id, in batches; a batch whose pack is over
 *    the limit is split until single files remain, and a file that alone is over the limit is left out.
 * 4. Those files are written to the worktree; the index lists every file of the commit, the others marked
 *    `skip-worktree` (outside the sparse checkout), so the repository is clean and git would read it the same way.
 * The packs of steps 2 and 3 are marked as promisor packs and the config names `origin` as the promisor remote, as
 * `git clone --filter=blob:none` does, so the repository stays valid for git itself.
 *
 * A server without version 2 or without `filter` (an old self-hosted server) gets isomorphic-git's own fetch: the
 * whole branch, under the same size limit, then the same sparse checkout.
 *
 * Blobs that were not fetched (older versions of the files, files outside the checkout) can be fetched later with
 * {@link fetchBlobs}; reading them before fails with isomorphic-git's `NotFoundError`.
 */
import * as iso from 'isomorphic-git';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { isConfigSafeBranchName } from '../cli/refname';
import type { IsoGitFs } from './fs';
import { writeIndexFile, type IndexEntryToWrite } from './index-file';
import { checkedTreeEntries } from './objects';
import { cappedAnswer, discoverV2, fetchPack, isPackTooLarge, lsRefs, type RemoteOptions } from './remote';

export interface SparseCloneProgress {
  readonly phase: 'connecting' | 'history' | 'files' | 'writing';
  /** Files downloaded or written so far, and of how many (`files` and `writing`). */
  readonly completed?: number;
  readonly total?: number;
  /** Bytes of the current pack received so far. */
  readonly bytes?: number;
}

export interface SparseCloneOptions extends RemoteOptions {
  /** isomorphic-git's file system client over the new repository's folder (empty), used with `dir: '/'`. */
  readonly fs: IsoGitFs;
  /** The branch to clone; default the remote's default branch. */
  readonly branch?: string;
  /** Which files of the branch's last commit are downloaded and checked out. */
  readonly include: (path: RelPath) => boolean;
  /** The largest pack held in memory, in bytes (default 100 MB). */
  readonly maxPackBytes?: number;
  /** Files per blob request (default 1,000). */
  readonly batchSize?: number;
  readonly onProgress?: (p: SparseCloneProgress) => void;
  /** isomorphic-git's object cache. */
  readonly cache?: object;
}

export interface SparseCloneResult {
  readonly branch: string;
  readonly head: string;
  /** Files checked out. */
  readonly checkedOut: number;
  /** Files of the commit outside the checkout (`include` refused them). */
  readonly outside: number;
  /** Files `include` wanted that were too large for the browser (each alone over the pack limit). */
  readonly tooLarge: readonly RelPath[];
  /** `filter`: history first, then the files (protocol version 2); `full`: the server could not filter. */
  readonly mode: 'filter' | 'full';
}

export const DEFAULT_MAX_PACK_BYTES = 100 * 1024 * 1024;
const DIR = '/';
const GITDIR = '/.git';

interface TreeFile {
  readonly path: RelPath;
  readonly oid: string;
  readonly mode: string;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Writes a pack and its index into the repository; `promisor` marks it as coming from a partial clone. */
export async function storePack(o: { fs: IsoGitFs; cache?: object }, pack: Uint8Array, promisor: boolean): Promise<void> {
  const name = `pack-${hex(pack.subarray(pack.length - 20))}`;
  const dir = `${GITDIR}/objects/pack`;
  await o.fs.promises.writeFile(`${dir}/${name}.pack`, pack);
  await iso.indexPack({ fs: o.fs, dir: DIR, gitdir: GITDIR, filepath: `.git/objects/pack/${name}.pack`, ...(o.cache ? { cache: o.cache } : {}) });
  if (promisor) await o.fs.promises.writeFile(`${dir}/${name}.promisor`, new Uint8Array());
}

/** Every file of a commit's tree, in tree order. */
async function listTree(o: { fs: IsoGitFs; cache?: object }, commit: string): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const cache = o.cache ?? {};
  const walkTree = async (oid: string, prefix: string): Promise<void> => {
    const { tree } = await iso.readTree({ fs: o.fs, dir: DIR, gitdir: GITDIR, oid, cache });
    for (const e of checkedTreeEntries(tree, oid)) {
      const path = prefix === '' ? e.path : `${prefix}/${e.path}`;
      if (e.type === 'tree') await walkTree(e.oid, path);
      else out.push({ path: path as RelPath, oid: e.oid, mode: e.mode });
    }
  };
  const { commit: c } = await iso.readCommit({ fs: o.fs, dir: DIR, gitdir: GITDIR, oid: commit, cache });
  await walkTree(c.tree, '');
  return out;
}

export interface FetchBlobsOptions extends RemoteOptions {
  readonly fs: IsoGitFs;
  readonly oids: readonly string[];
  readonly maxPackBytes?: number;
  readonly batchSize?: number;
  readonly cache?: object;
  /** Blobs stored so far, of how many. */
  readonly onProgress?: (completed: number, total: number, bytes: number) => void;
}

/**
 * Downloads blobs by id (protocol version 2 `want <blob>`) into the repository as promisor packs. A batch whose pack is
 * over the limit is split in halves; a blob that alone is over it is returned in `tooLarge` and not stored.
 */
export async function fetchBlobs(o: FetchBlobsOptions): Promise<{ readonly tooLarge: readonly string[] }> {
  const maxBytes = o.maxPackBytes ?? DEFAULT_MAX_PACK_BYTES;
  const size = Math.max(1, o.batchSize ?? 1000);
  const tooLarge: string[] = [];
  let done = 0;
  const run = async (wants: readonly string[]): Promise<void> => {
    if (wants.length === 0) return;
    let pack: Uint8Array;
    try {
      pack = await fetchPack({ ...o, wants, maxBytes, onBytes: (b) => o.onProgress?.(done, o.oids.length, b) });
    } catch (e) {
      if (!isPackTooLarge(e)) throw e;
      if (wants.length === 1) {
        tooLarge.push(wants[0]!);
        done++;
        return;
      }
      const half = Math.ceil(wants.length / 2);
      await run(wants.slice(0, half));
      await run(wants.slice(half));
      return;
    }
    await storePack(o, pack, true);
    done += wants.length;
    o.onProgress?.(done, o.oids.length, 0);
  };
  const unique = [...new Set(o.oids)];
  for (let i = 0; i < unique.length; i += size) await run(unique.slice(i, i + size));
  return { tooLarge };
}

/** Writes the remote, branch and promisor settings a partial clone has (`git clone --filter=blob:none`). */
async function writeConfig(o: SparseCloneOptions, branch: string, partial: boolean): Promise<void> {
  const set = (path: string, value: string | boolean | number) => iso.setConfig({ fs: o.fs, dir: DIR, gitdir: GITDIR, path, value });
  await set('core.repositoryformatversion', partial ? 1 : 0);
  await set('core.bare', false);
  // OPFS has neither executable bits nor symlinks: the index keeps the modes git recorded.
  await set('core.filemode', false);
  await set('core.symlinks', false);
  await set('core.logallrefupdates', true);
  await set('remote.origin.url', o.url);
  await set('remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  if (partial) {
    await set('remote.origin.promisor', true);
    await set('remote.origin.partialclonefilter', 'blob:none');
    await set('extensions.partialclone', 'origin');
  }
  await set(`branch.${branch}.remote`, 'origin');
  await set(`branch.${branch}.merge`, `refs/heads/${branch}`);
}

async function writeRefs(o: SparseCloneOptions, branch: string, head: string): Promise<void> {
  const w = (ref: string, value: string, symbolic = false) => iso.writeRef({ fs: o.fs, dir: DIR, gitdir: GITDIR, ref, value, force: true, symbolic });
  await w(`refs/heads/${branch}`, head);
  await w(`refs/remotes/origin/${branch}`, head);
  await w('refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`, true);
  await w('HEAD', `refs/heads/${branch}`, true);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new GitEditError('CANCELLED', 'The download was stopped.');
}

/** The error for a main branch whose name cannot go into the config or the refs (S5). */
function unusableMainBranch(name: string): GitEditError {
  return new GitEditError('INVALID_REF', 'The repository’s main branch has a name the browser cannot use.', { details: { name } });
}

/**
 * Clones `url` into the empty repository folder behind `fs` as a sparse partial clone (see the module comment). On
 * failure or cancellation the folder holds a partial repository: the caller removes it.
 */
export async function sparseClone(o: SparseCloneOptions): Promise<SparseCloneResult> {
  const maxBytes = o.maxPackBytes ?? DEFAULT_MAX_PACK_BYTES;
  const cache = o.cache ?? {};
  const report = o.onProgress ?? (() => {});
  report({ phase: 'connecting' });
  const caps = await discoverV2(o);
  if (caps && caps.objectFormat !== 'sha1')
    throw new GitEditError('UNSUPPORTED', 'Repositories with SHA-256 object names cannot be opened in the browser yet.');
  await iso.init({ fs: o.fs, dir: DIR, gitdir: GITDIR, defaultBranch: o.branch ?? 'main', noHooks: true });
  throwIfAborted(o.signal);

  let branch: string;
  let head: string;
  let mode: SparseCloneResult['mode'];
  if (caps?.lsRefs && caps.fetch?.has('filter')) {
    mode = 'filter';
    const refs = await lsRefs(o);
    const wanted = o.branch ? `refs/heads/${o.branch}` : (refs.find((r) => r.name === 'HEAD')?.target ?? null);
    const ref = wanted ? refs.find((r) => r.name === wanted) : undefined;
    // The server's answer is checked as fetch checks it (F58 review part 2): a branch, and a full object id.
    if (ref && wanted && (!wanted.startsWith('refs/heads/') || !/^[0-9a-f]{40}$/.test(ref.oid)))
      throw new GitEditError('NETWORK', 'The git host answered with a branch GitEdit.md cannot use.', {
        retryable: false,
        details: { reason: 'bad-ref' },
      });
    if (!ref || !wanted) {
      if (!o.branch && refs.length === 0) throw new GitEditError('NOT_FOUND', 'This repository is empty.', { details: { reason: 'empty-repository' } });
      throw new GitEditError('INVALID_REF', o.branch ? `There is no branch "${o.branch}" in this repository.` : 'This repository has no default branch.');
    }
    branch = wanted.slice('refs/heads/'.length);
    head = ref.oid;
    report({ phase: 'history', bytes: 0 });
    const pack = await fetchPack({ ...o, wants: [head], filter: 'blob:none', maxBytes, onBytes: (bytes) => report({ phase: 'history', bytes }) });
    throwIfAborted(o.signal);
    await storePack({ fs: o.fs, cache }, pack, true);
  } else {
    // No filter on this server: isomorphic-git's fetch (protocol version 1) of the whole branch, under the same limit.
    mode = 'full';
    // The server's main branch is checked before isomorphic-git writes it as a ref file (S5): on a file system that
    // refuses a `"` in a name (Windows), the write failed before the check below could refuse it.
    if (!o.branch) {
      // Its ref list under the limit of every answer that is not a pack (F58 review part 2, L2).
      const info = await iso.getRemoteInfo({ http: cappedHttp(o, 0, () => {}), url: o.url, ...(o.headers ? { headers: { ...o.headers } } : {}) });
      const target = typeof info.HEAD === 'string' && info.HEAD.startsWith('refs/heads/') ? info.HEAD.slice('refs/heads/'.length) : null;
      if (target !== null && !isConfigSafeBranchName(target)) throw unusableMainBranch(target);
      throwIfAborted(o.signal);
    }
    report({ phase: 'history', bytes: 0 });
    const capped = cappedHttp(o, maxBytes, (bytes) => report({ phase: 'history', bytes }));
    await iso.addRemote({ fs: o.fs, dir: DIR, gitdir: GITDIR, remote: 'origin', url: o.url, force: true });
    const fetched = await iso.fetch({
      fs: o.fs,
      http: capped,
      dir: DIR,
      gitdir: GITDIR,
      url: o.url,
      remote: 'origin',
      singleBranch: true,
      tags: false,
      ...(o.branch ? { ref: o.branch } : {}),
      ...(o.headers ? { headers: { ...o.headers } } : {}),
      cache,
    });
    if (!fetched.fetchHead) throw new GitEditError('NOT_FOUND', 'This repository is empty.', { details: { reason: 'empty-repository' } });
    head = fetched.fetchHead;
    branch = o.branch ?? (fetched.defaultBranch ?? 'refs/heads/main').replace(/^refs\/heads\//, '');
  }
  throwIfAborted(o.signal);
  // The server names the branch: it goes into the config and the refs only when it is a valid name (S5).
  if (!isConfigSafeBranchName(branch)) throw unusableMainBranch(branch);
  await writeConfig(o, branch, mode === 'filter');
  await writeRefs(o, branch, head);

  const files = await listTree({ fs: o.fs, cache }, head);
  const wanted = files.filter((f) => f.mode !== '160000' && o.include(f.path));
  let tooLargeOids = new Set<string>();
  if (mode === 'filter') {
    report({ phase: 'files', completed: 0, total: wanted.length });
    const r = await fetchBlobs({
      ...o,
      cache,
      oids: wanted.map((f) => f.oid),
      maxPackBytes: maxBytes,
      onProgress: (completed, total, bytes) => report({ phase: 'files', completed, total, bytes }),
    });
    tooLargeOids = new Set(r.tooLarge);
  }
  throwIfAborted(o.signal);

  // Checkout: the wanted files into the worktree, every file into the index.
  const checkout = wanted.filter((f) => !tooLargeOids.has(f.oid));
  const inCheckout = new Set(checkout.map((f) => f.path));
  const stats = new Map<string, IndexEntryToWrite['stat']>();
  report({ phase: 'writing', completed: 0, total: checkout.length });
  let written = 0;
  const made = new Set<string>(['']);
  const mkdirs = async (path: string) => {
    const parts = path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      if (made.has(d)) continue;
      await o.fs.promises.mkdir(`/${d}`).catch((e: { code?: string }) => {
        if (e.code !== 'EEXIST') throw e;
      });
      made.add(d);
    }
  };
  const queue = [...checkout];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      throwIfAborted(o.signal);
      const { blob } = await iso.readBlob({ fs: o.fs, dir: DIR, gitdir: GITDIR, oid: f.oid, cache });
      await mkdirs(f.path);
      await o.fs.promises.writeFile(`/${f.path}`, blob);
      const s = await o.fs.promises.lstat(`/${f.path}`);
      stats.set(f.path, { mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size, ino: s.ino });
      written++;
      if (written % 50 === 0 || written === checkout.length) report({ phase: 'writing', completed: written, total: checkout.length });
    }
  };
  // Folders are made one at a time (`made`), files written a few at a time.
  await Promise.all(Array.from({ length: 4 }, worker));
  const index = await writeIndexFile(
    files.map((f) => ({ path: f.path, oid: f.oid, mode: f.mode, stat: stats.get(f.path) ?? null, skipWorktree: !inCheckout.has(f.path) })),
  );
  await o.fs.promises.writeFile(`${GITDIR}/index`, index);
  return {
    branch,
    head,
    checkedOut: checkout.length,
    outside: files.length - checkout.length,
    tooLarge: wanted.filter((f) => tooLargeOids.has(f.oid)).map((f) => f.path),
    mode,
  };
}

/**
 * isomorphic-git's `http` plugin with each response body capped (`TOO_LARGE`): a pack (the `POST`) at `maxBytes`, with
 * its progress; the ref advertisement (the `GET`) as every answer that is not a pack ({@link cappedAnswer}).
 */
export function cappedHttp(o: Pick<RemoteOptions, 'http' | 'signal' | 'maxAnswerBytes'>, maxBytes: number, onBytes: (bytes: number) => void): iso.HttpClient {
  return {
    async request(req) {
      const res = await o.http.request({ ...req, ...(o.signal ? { signal: o.signal } : {}) });
      const body = res.body;
      if (!body) return res;
      if ((req.method ?? 'GET').toUpperCase() === 'GET') return { ...res, body: cappedAnswer(o, body) };
      async function* limited(src: AsyncIterableIterator<Uint8Array>): AsyncIterableIterator<Uint8Array> {
        let size = 0;
        for await (const chunk of src) {
          size += chunk.length;
          if (size > maxBytes)
            throw new GitEditError('TOO_LARGE', 'This repository is too large to open in the browser.', {
              retryable: false,
              details: { reason: 'pack-too-large', maxBytes },
            });
          onBytes(size);
          yield chunk;
        }
      }
      return { ...res, body: limited(body) };
    },
  };
}
