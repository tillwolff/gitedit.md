/**
 * The stash list of the web engine (FR-GIT-03, FR-GIT-04; packages/git/web-git-parity.md "Setting changes aside"):
 * `refs/stash` and its reflog, read and written as git does, so that `git stash list` shows what the browser set aside
 * (a downloaded copy of the repository, a local folder) and the browser reads what desktop git set aside. The entries'
 * commits themselves are made by the writer (`stashPush`), with git's shape: the worktree commit whose parents are
 * HEAD, the index commit and, with new files, the untracked files' commit.
 */
import * as iso from 'isomorphic-git';
import { GitEditError } from '@gitedit/platform';
import { GITEDIT_STASH_TAG } from '../cli/parsers';
import type { Oid, StashEntry } from '../types';
import { isoDate } from './dates';
import { DIR, GITDIR, readCommit, refOid, ZERO_OID, type ObjectStore } from './objects';

export const STASH_REF = 'refs/stash';
const LOG = `${GITDIR}/logs/refs/stash`;

/** One line of the stash's reflog (`<old> <new> <who> <time> <zone>\t<subject>`), oldest first in the file. */
interface ReflogLine {
  readonly old: string;
  readonly next: string;
  /** The line's text between the ids and the tab, kept as it is. */
  readonly who: string;
  readonly subject: string;
}

async function readLog(store: ObjectStore): Promise<ReflogLine[]> {
  let text: string;
  try {
    const b = await store.fs.promises.readFile(LOG);
    text = typeof b === 'string' ? b : new TextDecoder().decode(b);
  } catch {
    return [];
  }
  const out: ReflogLine[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    const head = tab < 0 ? line : line.slice(0, tab);
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (.*)$/.exec(head);
    if (!m) continue;
    out.push({ old: m[1]!, next: m[2]!, who: m[3]!, subject: tab < 0 ? '' : line.slice(tab + 1) });
  }
  return out;
}

async function writeLog(store: ObjectStore, lines: readonly ReflogLine[]): Promise<void> {
  if (lines.length === 0) {
    await store.fs.promises.unlink(LOG).catch(() => {});
    return;
  }
  await mkdirs(store, `${GITDIR}/logs/refs`);
  await store.fs.promises.writeFile(LOG, lines.map((l) => `${l.old} ${l.next} ${l.who}\t${l.subject}\n`).join(''));
}

async function mkdirs(store: ObjectStore, path: string): Promise<void> {
  const parts = path.split('/').filter(Boolean);
  for (let i = 1; i <= parts.length; i++)
    await store.fs.promises.mkdir(`/${parts.slice(0, i).join('/')}`).catch((e: { code?: string }) => {
      if (e.code !== 'EEXIST') throw e;
    });
}

/** `On main: message` / `WIP on main: …` to the branch and the message, as `parseStashList` reads `%gs`. */
function parseSubject(subject: string): { branch: string | null; message: string } {
  const m = /^(?:WIP on|On) (.+?): (.*)$/s.exec(subject);
  return m ? { branch: m[1] === '(no branch)' ? null : m[1]!, message: m[2]! } : { branch: null, message: subject };
}

/** The stash list, newest first (`stash@{0}` first), as the CLI engine's `stashes()` returns it. */
export async function readStashes(store: ObjectStore): Promise<StashEntry[]> {
  const tip = await refOid(store, STASH_REF);
  if (!tip) return [];
  let lines = await readLog(store);
  // A stash ref without a reflog (packed by another tool, the log removed): its one entry, named by its commit.
  if (lines.length === 0) {
    const c = await readCommit(store, tip);
    lines = [{ old: ZERO_OID, next: tip, who: '', subject: c.message.split('\n')[0] ?? '' }];
  }
  const out: StashEntry[] = [];
  for (const l of [...lines].reverse()) {
    let date = '';
    try {
      const c = await readCommit(store, l.next);
      date = isoDate(c.committer.timestamp, c.committer.timezoneOffset);
    } catch {
      continue;
    }
    const { branch, message } = parseSubject(l.subject);
    out.push({ oid: l.next, message, branch, date, ...(message.startsWith(GITEDIT_STASH_TAG) ? { gitEdit: true } : {}) });
  }
  return out;
}

/** Puts the stash commit `oid` on top of the list (`git stash store`): `refs/stash` and a reflog line. */
export async function storeStash(
  store: ObjectStore,
  oid: Oid,
  subject: string,
  who: { readonly name: string; readonly email: string; readonly timestamp: number; readonly timezoneOffset: number },
): Promise<void> {
  const old = (await refOid(store, STASH_REF)) ?? ZERO_OID;
  const lines = await readLog(store);
  const east = -who.timezoneOffset;
  const zone = `${east >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(east) / 60)).padStart(2, '0')}${String(Math.abs(east) % 60).padStart(2, '0')}`;
  await writeLog(store, [...lines, { old, next: oid, who: `${who.name} <${who.email}> ${who.timestamp} ${zone}`, subject: subject.split('\n')[0] ?? '' }]);
  await iso.writeRef({ fs: store.fs, dir: DIR, gitdir: GITDIR, ref: STASH_REF, value: oid, force: true });
}

/**
 * Removes the entry with commit `oid` from the list (`git stash drop`, which is `reflog delete --updateref --rewrite`):
 * the next newer line takes over its old id, `refs/stash` names the newest entry left, and goes with the last one.
 */
export async function dropStash(store: ObjectStore, oid: Oid): Promise<void> {
  const tip = await refOid(store, STASH_REF);
  let lines = await readLog(store);
  if (lines.length === 0 && tip) lines = [{ old: ZERO_OID, next: tip, who: '', subject: '' }];
  const at = lines.map((l) => l.next).lastIndexOf(oid);
  if (!tip || at < 0) throw new GitEditError('NOT_FOUND', 'The set-aside changes no longer exist.', { details: { oid } });
  const next = lines.slice();
  const removed = next.splice(at, 1)[0]!;
  if (at < next.length) next[at] = { ...next[at]!, old: removed.old };
  if (next.length === 0) {
    await writeLog(store, []);
    await iso.deleteRef({ fs: store.fs, dir: DIR, gitdir: GITDIR, ref: STASH_REF });
    return;
  }
  await writeLog(store, next);
  await iso.writeRef({ fs: store.fs, dir: DIR, gitdir: GITDIR, ref: STASH_REF, value: next[next.length - 1]!.next, force: true });
}
