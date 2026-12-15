/**
 * Fetching for the web engine (D-12, D-60; IMPLEMENTATION 3.7 "History deepens lazily with filter"): the remote's
 * branches with their new commits and folders, without file contents (`filter blob:none`), as the clone did. The
 * branches' tips this repository already has go along as `have`s, so the server sends only what is new; the files the
 * app needs from the new commits are downloaded when a pull or a branch switch checks them out ({@link fetchBlobs}).
 *
 * A server without protocol version 2 or without `filter` gets isomorphic-git's own fetch (the whole new history with
 * its files), under the same pack size limit; it cannot be stopped halfway (every major git host speaks version 2).
 *
 * Branch names and object ids from the server are checked before they become refs: one that is not a valid branch
 * name or id is left out.
 */
import * as iso from 'isomorphic-git';
import { GitEditError } from '@gitedit/platform';
import { branchNameProblem, isNfc } from '../cli/refname';
import { DIR, GITDIR, hasObject, isNotFound, type ObjectStore } from './objects';
import { discoverV2, fetchPack, lsRefs, type RemoteOptions } from './remote';
import { cappedHttp, storePack } from './sparse-clone';

const OID = /^[0-9a-f]{40}$/;

export interface WebFetchOptions extends RemoteOptions {
  readonly store: ObjectStore;
  /** The remote's name in this repository (`origin`). */
  readonly remote: string;
  /** Remove remote-tracking branches the remote no longer has. */
  readonly prune?: boolean;
  readonly maxPackBytes: number;
  readonly onProgress?: (p: { phase: 'connecting' | 'history'; bytes?: number }) => void;
}

export interface WebFetchResult {
  readonly updatedRefs: readonly { readonly ref: string; readonly from: string | null; readonly to: string | null }[];
  /** The remote's default branch (`main`), when it said. */
  readonly defaultBranch: string | null;
}

const enc = new TextEncoder();

async function localRefs(s: ObjectStore, prefix: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const names = await iso.listRefs({ fs: s.fs, dir: DIR, gitdir: GITDIR, filepath: prefix }).catch(() => [] as string[]);
  for (const n of names) {
    const ref = `${prefix}/${n}`;
    try {
      out.set(ref, await iso.resolveRef({ fs: s.fs, dir: DIR, gitdir: GITDIR, ref, depth: 1 }));
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }
  return out;
}

/** Fetches the remote's branches into `refs/remotes/<remote>/` (see the module comment) and writes `FETCH_HEAD`. */
export async function webFetch(o: WebFetchOptions): Promise<WebFetchResult> {
  const s = o.store;
  const report = o.onProgress ?? (() => {});
  report({ phase: 'connecting' });
  const caps = await discoverV2(o);
  if (caps && caps.objectFormat !== 'sha1') throw new GitEditError('UNSUPPORTED', 'Repositories with SHA-256 object names cannot be used in the browser yet.');
  const trackingPrefix = `refs/remotes/${o.remote}`;
  const before = await localRefs(s, trackingPrefix);
  // `refs/remotes/<remote>/HEAD` is a symbolic ref: not a branch of the remote.
  const symbolicHead = `${trackingPrefix}/HEAD`;
  before.delete(symbolicHead);
  let remoteBranches: Map<string, string>;
  let defaultBranch: string | null = null;
  if (caps?.lsRefs && caps.fetch?.has('filter')) {
    const refs = await lsRefs(o);
    remoteBranches = new Map(
      refs
        .filter((r) => {
          if (!r.name.startsWith('refs/heads/') || !OID.test(r.oid)) return false;
          const name = r.name.slice('refs/heads/'.length);
          // A name in another Unicode form than NFC would land on its NFC twin's ref file (F58 review part 2): left out.
          return branchNameProblem(name) === null && isNfc(name);
        })
        .map((r) => [r.name.slice('refs/heads/'.length), r.oid]),
    );
    const head = refs.find((r) => r.name === 'HEAD')?.target;
    defaultBranch = head?.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : null;
    const wants: string[] = [];
    for (const oid of new Set(remoteBranches.values())) if (!(await hasObject(s, oid))) wants.push(oid);
    if (wants.length > 0) {
      const haves = new Set<string>([...before.values(), ...(await localRefs(s, 'refs/heads')).values()]);
      report({ phase: 'history', bytes: 0 });
      const pack = await fetchPack({
        ...o,
        wants,
        haves: [...haves].slice(0, 256),
        filter: 'blob:none',
        maxBytes: o.maxPackBytes,
        onBytes: (bytes) => report({ phase: 'history', bytes }),
      });
      await storePack(s, pack, true);
    }
  } else {
    // An old server: isomorphic-git's fetch (protocol version 1, no filter), every branch.
    report({ phase: 'history', bytes: 0 });
    const r = await iso
      .fetch({
        fs: s.fs,
        // Under the same limit as the version 2 fetch (F58 review part 2): a server cannot fill the worker's memory.
        http: cappedHttp(o, o.maxPackBytes, (bytes) => report({ phase: 'history', bytes })),
        dir: DIR,
        gitdir: GITDIR,
        cache: s.cache,
        url: o.url,
        remote: o.remote,
        singleBranch: false,
        tags: false,
        prune: false,
        ...(o.headers ? { headers: { ...o.headers } } : {}),
      })
      .catch((e: unknown) => {
        // It writes every branch itself: one in another Unicode form than NFC is refused by the file system (F58 review
        // part 2), and this fetch cannot leave it out as the version 2 fetch does.
        if ((e as { code?: unknown } | null)?.code === 'EINVAL')
          throw new GitEditError(
            'UNSUPPORTED',
            'This repository has a branch whose name is written in another Unicode form than the browser uses. Fetch it in the desktop app.',
            {
              details: { reason: 'web-nfd-name' },
            },
          );
        throw e;
      });
    defaultBranch = r.defaultBranch?.replace(/^refs\/heads\//, '') ?? null;
    remoteBranches = new Map(
      [...(await localRefs(s, trackingPrefix))].filter(([ref]) => ref !== symbolicHead).map(([ref, oid]) => [ref.slice(trackingPrefix.length + 1), oid]),
    );
  }

  const updatedRefs: { ref: string; from: string | null; to: string | null }[] = [];
  for (const [name, oid] of remoteBranches) {
    const ref = `${trackingPrefix}/${name}`;
    const from = before.get(ref) ?? null;
    if (from === oid) continue;
    await iso.writeRef({ fs: s.fs, dir: DIR, gitdir: GITDIR, ref, value: oid, force: true });
    updatedRefs.push({ ref, from, to: oid });
  }
  if (o.prune) {
    for (const [ref, oid] of before) {
      if (remoteBranches.has(ref.slice(trackingPrefix.length + 1))) continue;
      await iso.deleteRef({ fs: s.fs, dir: DIR, gitdir: GITDIR, ref });
      updatedRefs.push({ ref, from: oid, to: null });
    }
  }
  if (defaultBranch && remoteBranches.has(defaultBranch))
    await iso.writeRef({ fs: s.fs, dir: DIR, gitdir: GITDIR, ref: symbolicHead, value: `${trackingPrefix}/${defaultBranch}`, symbolic: true, force: true });
  // `FETCH_HEAD`: what git writes after a fetch; its time is the snapshot's "last fetched".
  const lines = [...remoteBranches].map(([name, oid]) => `${oid}\tnot-for-merge\tbranch '${name}' of ${o.url}\n`).join('');
  await s.fs.promises.writeFile(`${GITDIR}/FETCH_HEAD`, enc.encode(lines));
  return { updatedRefs, defaultBranch };
}
