/**
 * The web engine's view of a merge or rebase in progress (FR-GIT-14; packages/git/web-git-parity.md "Merges"): read from
 * git's own state files, as the CLI engine's `operation()` and `conflicts()` read them, so that a merge the browser
 * started, or one desktop git left in a local folder (F59), looks the same to the app.
 */
import * as iso from 'isomorphic-git';
import type { RelPath } from '@gitedit/platform';
import { labelFromMergeMsg, shortRefName } from '../cli/parsers';
import type { ConflictEntry, ConflictStage, OperationKind, OperationState } from '../types';
import { conflictKindOfStages, type IndexEntry } from './index-file';
import { DIR, GITDIR, listRemotes, refOid, type ObjectStore } from './objects';

const isOid = (s: string) => /^[0-9a-f]{40}$/.test(s);

/** A state file's text (`MERGE_HEAD`, `rebase-merge/onto`), or `null` when it does not exist. */
export async function readStateFile(store: ObjectStore, name: string): Promise<string | null> {
  try {
    const b = await store.fs.promises.readFile(`${GITDIR}/${name}`);
    return typeof b === 'string' ? b : new TextDecoder().decode(b);
  } catch {
    return null;
  }
}

async function exists(store: ObjectStore, name: string): Promise<boolean> {
  return store.fs.promises.lstat(`${GITDIR}/${name}`).then(
    () => true,
    () => false,
  );
}

/** The branch HEAD names (`main`), or the short id of a detached HEAD. */
export async function headLabel(store: ObjectStore): Promise<string> {
  const text = ((await readStateFile(store, 'HEAD')) ?? '').trim();
  return text.startsWith('ref: ') ? shortRefName(text.slice(5)) : text.slice(0, 7);
}

/** A branch at `oid` (local first, then remote; never a remote's `HEAD`), else the short id, as the CLI engine labels. */
export async function labelFor(store: ObjectStore, oid: string): Promise<string> {
  if (!isOid(oid)) return oid;
  const base = { fs: store.fs, dir: DIR, gitdir: GITDIR };
  for (const name of (await iso.listBranches(base).catch(() => [] as string[])).sort()) if ((await refOid(store, `refs/heads/${name}`)) === oid) return name;
  for (const remote of (await listRemotes(store.fs).catch(() => [] as { remote: string }[])).map((r) => r.remote).sort())
    for (const name of (await iso.listBranches({ ...base, remote }).catch(() => [] as string[])).sort())
      if (name !== 'HEAD' && (await refOid(store, `refs/remotes/${remote}/${name}`)) === oid) return `${remote}/${name}`;
  return oid.slice(0, 7);
}

/**
 * The operation in progress, as the CLI engine's `operation()` reports it: a merge (`MERGE_HEAD`), a rebase
 * (`rebase-merge`, `rebase-apply`), `am`, a cherry-pick or revert, a bisect. `own`: whether GitEdit started it (always
 * for a repository in the browser's own storage, which only GitEdit writes; never in a local folder).
 */
export async function readOperation(store: ObjectStore, o: { readonly own: boolean }): Promise<OperationState | null> {
  const has = async (n: string) => exists(store, n);
  const read = async (n: string) => ((await readStateFile(store, n)) ?? '').trim();
  const current = await headLabel(store);
  let kind: OperationKind | null = null;
  let incoming: string | undefined;
  let ours = current;
  let theirs = '';
  let onto: string | undefined;
  let origHead: string | undefined;
  let branch: string | undefined;
  let step: { current: number; total: number } | undefined;
  let message: string | undefined;
  const rebaseMerge = await has('rebase-merge');
  const rebaseApply = await has('rebase-apply');
  if (rebaseMerge || (rebaseApply && !(await has('rebase-apply/applying')))) {
    kind = 'rebase';
    const dir = rebaseMerge ? 'rebase-merge' : 'rebase-apply';
    const [headName, ontoOid, a, b, picking, orig] = await Promise.all([
      read(`${dir}/head-name`),
      read(`${dir}/onto`),
      read(rebaseMerge ? `${dir}/msgnum` : `${dir}/next`),
      read(rebaseMerge ? `${dir}/end` : `${dir}/last`),
      read('REBASE_HEAD'),
      read(`${dir}/orig-head`),
    ]);
    onto = ontoOid || undefined;
    if (isOid(orig)) origHead = orig;
    if (isOid(picking)) incoming = picking;
    // During a rebase git swaps the sides: "ours" is the branch being rebased onto, "theirs" the replayed commits.
    ours = onto ? await labelFor(store, onto) : current;
    theirs = headName.startsWith('refs/') ? shortRefName(headName) : headName || 'rebased commits';
    if (headName.startsWith('refs/heads/')) branch = headName.slice('refs/heads/'.length);
    if (a && b) step = { current: Number(a), total: Number(b) };
    const msg = await readStateFile(store, 'rebase-merge/message');
    if (msg) message = msg;
  } else if (rebaseApply) {
    kind = 'am';
    theirs = 'patch';
  } else if (await has('MERGE_HEAD')) {
    kind = 'merge';
    incoming = (await read('MERGE_HEAD')).split('\n')[0] || undefined;
    const msg = await readStateFile(store, 'MERGE_MSG');
    if (msg !== null) message = msg;
    theirs = labelFromMergeMsg(message ?? '') ?? (incoming ? await labelFor(store, incoming) : 'incoming');
  } else if ((await has('CHERRY_PICK_HEAD')) || (await has('REVERT_HEAD')) || (await has('sequencer'))) {
    const pick = (await has('CHERRY_PICK_HEAD')) ? 'CHERRY_PICK_HEAD' : (await has('REVERT_HEAD')) ? 'REVERT_HEAD' : null;
    if (pick) {
      kind = pick === 'CHERRY_PICK_HEAD' ? 'cherry-pick' : 'revert';
      incoming = (await read(pick)) || undefined;
    } else {
      const todo = await read('sequencer/todo');
      kind = /^revert\b/m.test(todo) && !/^pick\b/m.test(todo) ? 'revert' : 'cherry-pick';
    }
    theirs = incoming ? incoming.slice(0, 7) : kind;
    const msg = await readStateFile(store, 'MERGE_MSG');
    if (msg !== null) message = msg;
  } else if (await has('BISECT_LOG')) {
    kind = 'bisect';
    theirs = 'bisect';
  }
  if (!kind) return null;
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
    startedByGitEdit: o.own,
  };
}

/** What makes the operation's state different for the snapshot's fingerprint. */
export async function operationFingerprint(store: ObjectStore): Promise<string> {
  const parts: string[] = [];
  for (const n of ['MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge/msgnum', 'rebase-apply/next', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'])
    parts.push(((await readStateFile(store, n)) ?? '-').trim().slice(0, 40));
  return parts.join(',');
}

/**
 * The unmerged paths of the index with their stages, labelled as the CLI engine's `conflicts()` labels them: the
 * operation's sides, or (no operation: set-aside changes that overlapped when they were put back) the branch and
 * `Set-aside changes`.
 */
export async function conflictsOf(store: ObjectStore, index: readonly IndexEntry[], op: OperationState | null): Promise<ConflictEntry[]> {
  const byPath = new Map<RelPath, Map<number, ConflictStage>>();
  for (const e of index) {
    if (e.stage === 0) continue;
    let m = byPath.get(e.path);
    if (!m) byPath.set(e.path, (m = new Map()));
    m.set(e.stage, { oid: e.oid, mode: e.mode });
  }
  const oursLabel = op ? op.oursLabel : await headLabel(store);
  const theirsLabel = op ? op.theirsLabel : 'Set-aside changes';
  return [...byPath.entries()].map(([path, m]) => {
    const [base, ours, theirs] = [m.get(1), m.get(2), m.get(3)];
    return {
      path,
      kind: conflictKindOfStages({ 1: base, 2: ours, 3: theirs }),
      ...(base ? { base } : {}),
      ...(ours ? { ours } : {}),
      ...(theirs ? { theirs } : {}),
      oursLabel,
      theirsLabel,
    };
  });
}
