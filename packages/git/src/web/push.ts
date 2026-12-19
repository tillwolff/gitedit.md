/**
 * Pushing for the web engine (D-12, D-60; IMPLEMENTATION 3.7 "Push: our own receive-pack request containing only the
 * new objects"): isomorphic-git's `push` walks whole trees to find what to send and fails on a sparse partial clone,
 * whose blobs outside the checkout were never downloaded. Here the pack holds only the commits the remote lacks and,
 * per commit, the trees and files that differ from its parents, which this repository always has: it made them.
 *
 * git's smart HTTP protocol for `git-receive-pack` (there is no version 2 of it): the advertisement (`GET
 * info/refs?service=git-receive-pack`) names the remote's refs and capabilities; the request (`POST git-receive-pack`)
 * carries one command per ref (`<old> <new> <ref>`) and the pack; the answer is the `report-status` (`unpack ok`, then
 * `ok <ref>` or `ng <ref> <reason>`), inside side-band channel 1 when the server offers `side-band-64k`, with the
 * remote's messages (GitHub's "Create a pull request" link) on channel 2.
 *
 * As `git push` does before it sends anything, a branch that is not a fast-forward of the remote's is refused here
 * (`non-fast-forward`), since a git host may accept a forced update; `expectedOld` (force with lease) allows any update
 * of a remote branch that is still where this repository last saw it.
 */
import * as iso from 'isomorphic-git';
import { GitEditError } from '@gitedit/platform';
import { commitsBetween, DIR, GITDIR, hasObject, isAncestor, newObjectsOfTree, readCommit, ZERO_OID, type ObjectStore } from './objects';
import { cappedAnswer, FLUSH, httpFailure, pkt, readPkts, type RemoteOptions } from './remote';

const dec = new TextDecoder();
const AGENT = 'git/gitedit.md';

/** What the remote has: its refs and what its `git-receive-pack` can do. */
export interface ReceivePackAdvertisement {
  readonly refs: ReadonlyMap<string, string>;
  readonly caps: ReadonlySet<string>;
}

/** One ref to update: `next` `null` deletes it. */
export interface RefUpdate {
  /** The remote's ref (`refs/heads/docs/x`). */
  readonly ref: string;
  readonly next: string | null;
  /** Force with lease: the remote ref must still be at this commit (`ZERO_OID`: must not exist); then any update goes. */
  readonly expectedOld?: string;
}

/** What happened to one ref. */
export interface RefPushResult {
  readonly ref: string;
  /** The remote's commit before (`ZERO_OID` when the ref did not exist). */
  readonly old: string;
  readonly status: 'up-to-date' | 'ok' | 'rejected' | 'already-gone';
  /** For `rejected`: `non-fast-forward`, `stale info`, or the remote's reason. */
  readonly reason?: string;
}

export interface WebPushOptions extends RemoteOptions {
  readonly store: ObjectStore;
  readonly updates: readonly RefUpdate[];
  /**
   * Commits the remote had when this repository last fetched, by the remote's ref (`refs/heads/x` from
   * `refs/remotes/origin/x`): those of refs the remote still advertises are taken as there, so a push after the remote
   * moved on does not send history it already has. A ref the remote no longer has is not trusted (its commits may be gone).
   */
  readonly known?: ReadonlyMap<string, string>;
  /** The largest pack to send, in bytes. */
  readonly maxPackBytes?: number;
  readonly onProgress?: (p: { phase: 'connecting' | 'counting' | 'sending'; message: string }) => void;
}

export interface WebPushResult {
  readonly refs: readonly RefPushResult[];
  /** The remote's messages (channel 2), one per line, without `remote: `. */
  readonly remoteMessages: readonly string[];
  /** Objects sent. */
  readonly objects: number;
}

const base = (url: string) => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end--;
  return url.slice(0, end);
};

async function* asyncOf(...parts: Uint8Array[]): AsyncIterableIterator<Uint8Array> {
  for (const p of parts) yield p;
}

/** The remote's refs for pushing (`GET info/refs?service=git-receive-pack`). */
export async function receivePackAdvertisement(o: RemoteOptions): Promise<ReceivePackAdvertisement> {
  const url = `${base(o.url)}/info/refs?service=git-receive-pack`;
  const res = await o.http.request({ url, method: 'GET', headers: { ...o.headers, 'User-Agent': AGENT }, ...(o.signal ? { signal: o.signal } : {}) });
  if (res.statusCode !== 200) throw httpFailure(res.statusCode, res.statusMessage, url, o.headers);
  const refs = new Map<string, string>();
  let caps = new Set<string>();
  let first = true;
  let sawService = false;
  for await (const p of readPkts(cappedAnswer(o, res.body))) {
    if (p.kind === 'flush') {
      if (sawService && first) {
        sawService = false;
        continue;
      }
      break;
    }
    if (p.kind !== 'data') continue;
    const line = dec.decode(p.data).replace(/\n$/, '');
    if (first && line.startsWith('# service=')) {
      sawService = true;
      continue;
    }
    if (line.startsWith('ERR ')) throw new GitEditError('GIT_FAILED', `The git server refused: ${line.slice(4)}`);
    const nul = line.indexOf('\0');
    const head = nul >= 0 ? line.slice(0, nul) : line;
    if (first && nul >= 0)
      caps = new Set(
        line
          .slice(nul + 1)
          .split(' ')
          .filter((c) => c !== ''),
      );
    first = false;
    const [oid, name] = head.split(' ');
    // An empty repository advertises `capabilities^{}` with the zero id.
    if (oid && name && name !== 'capabilities^{}') refs.set(name, oid);
  }
  return { refs, caps };
}

/** The objects a push of `tips` sends: the commits the remote lacks and what they change relative to their parents. */
async function objectsToSend(store: ObjectStore, tips: readonly string[], known: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const commits = await commitsBetween(store, tips, known, signal);
  const trees = new Set<string>();
  const blobs = new Set<string>();
  for (const oid of commits) {
    const c = await readCommit(store, oid);
    const parents = c.parent.length > 0 ? c.parent : [null];
    for (const p of parents)
      await newObjectsOfTree(store, p === null ? null : ((await readCommit(store, p).catch(() => null))?.tree ?? null), c.tree, { trees, blobs });
  }
  // A file this repository never downloaded came from the remote (a merge's other side): the remote has it.
  const have: string[] = [];
  for (const b of blobs) if (await hasObject(store, b)) have.push(b);
  return [...commits, ...trees, ...have];
}

/**
 * Pushes `updates` (see the module comment). Refs that are up to date are not sent; a ref that would not be a
 * fast-forward (and has no `expectedOld`) is not sent and comes back `rejected`.
 */
export async function webPush(o: WebPushOptions): Promise<WebPushResult> {
  const report = o.onProgress ?? (() => {});
  report({ phase: 'connecting', message: 'Connecting' });
  const adv = await receivePackAdvertisement(o);
  const results: RefPushResult[] = [];
  const commands: { old: string; next: string; ref: string }[] = [];
  for (const u of o.updates) {
    const old = adv.refs.get(u.ref) ?? ZERO_OID;
    const next = u.next ?? ZERO_OID;
    if (u.next === null && old === ZERO_OID) {
      results.push({ ref: u.ref, old, status: 'already-gone' });
      continue;
    }
    if (old === next) {
      results.push({ ref: u.ref, old, status: 'up-to-date' });
      continue;
    }
    if (u.expectedOld !== undefined) {
      if (u.expectedOld !== old) {
        results.push({ ref: u.ref, old, status: 'rejected', reason: 'stale info' });
        continue;
      }
    } else if (u.next !== null && old !== ZERO_OID && !(await isAncestor(o.store, old, u.next))) {
      // The remote has commits this branch lacks (or ones this repository never fetched).
      results.push({ ref: u.ref, old, status: 'rejected', reason: 'non-fast-forward' });
      continue;
    }
    if (u.next === null && !adv.caps.has('delete-refs'))
      throw new GitEditError('UNSUPPORTED', 'This git server does not let branches be deleted.', { details: { ref: u.ref } });
    commands.push({ old, next, ref: u.ref });
  }
  if (commands.length === 0) return { refs: results, remoteMessages: [], objects: 0 };

  report({ phase: 'counting', message: 'Counting the new objects' });
  const tips = commands.filter((c) => c.next !== ZERO_OID).map((c) => c.next);
  const known = [...new Set([...adv.refs.values(), ...[...(o.known ?? new Map<string, string>())].filter(([ref]) => adv.refs.has(ref)).map(([, oid]) => oid)])];
  const oids = tips.length > 0 ? await objectsToSend(o.store, tips, known, o.signal) : [];
  let pack = new Uint8Array(0);
  if (tips.length > 0) {
    const packed = await iso.packObjects({ fs: o.store.fs, dir: DIR, gitdir: GITDIR, cache: o.store.cache, oids });
    pack = packed.packfile ?? new Uint8Array(0);
    if (o.maxPackBytes !== undefined && pack.length > o.maxPackBytes)
      throw new GitEditError('TOO_LARGE', 'These changes are too large to push from the browser.', {
        retryable: false,
        details: { reason: 'push-too-large', bytes: pack.length, maxBytes: o.maxPackBytes },
      });
  }
  const sideBand = adv.caps.has('side-band-64k');
  const caps = ['report-status', ...(sideBand ? ['side-band-64k'] : []), ...(adv.caps.has('quiet') ? ['quiet'] : []), `agent=${AGENT}`];
  const lines = commands.map((c, i) => pkt(`${c.old} ${c.next} ${c.ref}${i === 0 ? `\0${caps.join(' ')}` : ''}\n`));

  report({ phase: 'sending', message: `Sending ${oids.length} objects` });
  const url = `${base(o.url)}/git-receive-pack`;
  const res = await o.http.request({
    url,
    method: 'POST',
    headers: {
      ...o.headers,
      'Content-Type': 'application/x-git-receive-pack-request',
      Accept: 'application/x-git-receive-pack-result',
      'User-Agent': AGENT,
    },
    body: asyncOf(...lines, FLUSH, ...(pack.length > 0 ? [pack] : [])),
    ...(o.signal ? { signal: o.signal } : {}),
  });
  if (res.statusCode !== 200) throw httpFailure(res.statusCode, res.statusMessage, url, o.headers);

  const messages: string[] = [];
  const statusLines: string[] = [];
  const addMessages = (text: string) => {
    for (const l of text.split(/[\r\n]+/)) {
      const t = l.replace(/^remote:\s?/, '').trimEnd();
      if (t !== '') messages.push(t);
    }
  };
  if (sideBand) {
    const inner: Uint8Array[] = [];
    for await (const p of readPkts(cappedAnswer(o, res.body))) {
      if (p.kind !== 'data') {
        if (p.kind === 'flush') break;
        continue;
      }
      const band = p.data[0];
      if (band === 1) inner.push(p.data.slice(1));
      else if (band === 2) addMessages(dec.decode(p.data.subarray(1)));
      else if (band === 3)
        throw new GitEditError('REMOTE_REJECTED', `The git server stopped: ${dec.decode(p.data.subarray(1)).trim()}`, {
          details: { remoteMessages: messages },
        });
    }
    for await (const p of readPkts(asyncOf(...inner))) if (p.kind === 'data') statusLines.push(dec.decode(p.data).replace(/\n$/, ''));
  } else {
    for await (const p of readPkts(cappedAnswer(o, res.body))) {
      if (p.kind === 'flush') break;
      if (p.kind === 'data') statusLines.push(dec.decode(p.data).replace(/\n$/, ''));
    }
  }
  const unpack = statusLines.find((l) => l.startsWith('unpack '));
  if (unpack && unpack !== 'unpack ok')
    throw new GitEditError('REMOTE_REJECTED', `The git server could not store the changes: ${unpack.slice('unpack '.length)}`, {
      details: { reason: unpack.slice('unpack '.length), remoteMessages: messages },
    });
  for (const c of commands) {
    const ok = statusLines.includes(`ok ${c.ref}`);
    const ng = statusLines.find((l) => l.startsWith(`ng ${c.ref} `));
    if (ok) results.push({ ref: c.ref, old: c.old, status: 'ok' });
    else results.push({ ref: c.ref, old: c.old, status: 'rejected', reason: ng ? ng.slice(`ng ${c.ref} `.length) : 'no answer from the server' });
  }
  return { refs: results, remoteMessages: messages, objects: oids.length };
}
