/**
 * Three-way merges for the web engine (D-12; IMPLEMENTATION 3.7; packages/git/web-git-parity.md "Merges"): of one file's
 * text and of whole trees, path by path, on a sparse partial clone, with the results `git merge` (merge-ort) gives.
 * Only files both sides changed, and the candidates of a rename, need their contents, and only those are downloaded
 * (`fetchMissing`).
 *
 * - Text: git's own line merge (`@gitedit/diff/merge3`, a port of xdiff's `xdl_merge` at git merge's `zealous` level)
 *   on bytes, so the clean results and the conflict markers are the ones git writes, in any encoding.
 * - Renames: isomorphic-git detects none. Each side's renames come from {@link detectRenames} (git's diffcore-rename,
 *   `-M50%`, `merge.renameLimit` 7000), for the files the other side changed or deleted (merge-ort's "relevant
 *   sources": a rename of a file the other side left alone merges the same as a delete and an add). A page renamed on
 *   one side and edited on the other merges into the new name, as with git.
 * - Conflicts come back with git's index stages (base, ours, theirs) and what git leaves in the working tree: the text
 *   with conflict markers (`<<<<<<< HEAD` … `>>>>>>> feature`, with `:path` after each label when a rename moved the
 *   file), or one side's version (a binary file keeps ours; a file deleted on one side keeps the other's).
 *
 * Not like git (packages/git/web-git-parity.md "Gaps that remain"): directory renames (a file added on one side into a
 * folder the other side renamed stays in the old folder), a criss-cross history merges on one merge base (git merges
 * the bases first), `zdiff3` writes `diff3` markers, the `conflict-marker-size` and `merge` attributes are not read, and
 * a file and a folder of the same name on the two sides is refused (git renames the file to `name~HEAD`).
 */
import * as iso from 'isomorphic-git';
import { merge3, renderWithMarkers, splitRecords, type MergeStyle } from '@gitedit/diff/merge3';
import { GitEditError, type RelPath } from '@gitedit/platform';
import type { ConflictKind } from '../types';
import { conflictKindOfStages } from './index-file';
import { diffTreeIds, DIR, flatTree, GITDIR, isNotFound, writeTreeOf, type ObjectStore, type TreeChange, type TreeFile } from './objects';
import { detectRenames, type RenameCandidate } from './renames';

/** git's test for binary content: a NUL in the first 8,000 bytes. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** One UTF-16 unit per byte (0 to 255), so `\n` still splits lines and every byte round-trips. */
function toByteString(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
}

const fromByteString = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** The labels git writes after its conflict markers (`<<<<<<< HEAD`, `>>>>>>> feature`, `||||||| 1a2b3c4`). */
export interface MergeLabels {
  readonly ours: string;
  readonly theirs: string;
  readonly base?: string;
}

export type ContentMerge =
  | { readonly kind: 'clean'; readonly bytes: Uint8Array }
  /** Overlapping lines: the text with git's conflict markers, and how many regions they mark. */
  | { readonly kind: 'conflict'; readonly bytes: Uint8Array; readonly hunks: number }
  /** A binary file changed on both sides differently: git keeps ours in the working tree. */
  | { readonly kind: 'binary' };

/**
 * Merges one file's versions as git's ll-merge does: `base` `null` when the file did not exist (both sides added it:
 * merged against an empty file). Lines are bytes, not decoded text: a BOM, Latin-1 or any other encoding comes out
 * exactly as it went in.
 */
export function mergeContent(
  base: Uint8Array | null,
  ours: Uint8Array,
  theirs: Uint8Array,
  o: { readonly labels?: MergeLabels; readonly style?: MergeStyle; readonly markerSize?: number } = {},
): ContentMerge {
  const b = base ?? new Uint8Array(0);
  if (same(ours, theirs)) return { kind: 'clean', bytes: ours };
  if (base && same(b, ours)) return { kind: 'clean', bytes: theirs };
  if (base && same(b, theirs)) return { kind: 'clean', bytes: ours };
  if (looksBinary(b) || looksBinary(ours) || looksBinary(theirs)) return { kind: 'binary' };
  const [rb, ro, rt] = [b, ours, theirs].map((x) => splitRecords(toByteString(x))) as [string[], string[], string[]];
  const style = o.style ?? 'merge';
  const parts = merge3(rb, ro, rt, { style, level: 'zealous' });
  const hunks = parts.filter((p) => p.kind === 'conflict').length;
  const labels = o.labels ?? { ours: '', theirs: '' };
  const text = renderWithMarkers(parts, rb, ro, rt, {
    ...(labels.ours ? { mine: toByteString(new TextEncoder().encode(labels.ours)) } : {}),
    ...(labels.theirs ? { theirs: toByteString(new TextEncoder().encode(labels.theirs)) } : {}),
    ...(labels.base ? { base: toByteString(new TextEncoder().encode(labels.base)) } : {}),
    ...(o.markerSize !== undefined ? { markerSize: o.markerSize } : {}),
    style,
  });
  return hunks === 0 ? { kind: 'clean', bytes: fromByteString(text) } : { kind: 'conflict', bytes: fromByteString(text), hunks };
}

/**
 * Merges the changes from `base` to `ours` and from `base` to `theirs` (`null`: the file does not exist there; both
 * sides adding a file merge against an empty one). `null` when they overlap, or when a binary file changed on both
 * sides differently.
 */
export function mergeText(base: Uint8Array | null, ours: Uint8Array, theirs: Uint8Array): Uint8Array | null {
  const r = mergeContent(base, ours, theirs);
  return r.kind === 'clean' ? r.bytes : null;
}

export interface TreeMergeOptions {
  readonly store: ObjectStore;
  /** Downloads blobs this partial clone lacks; absent or failing, a merge that needs one fails with `NOT_FOUND`. */
  readonly fetchMissing?: (oids: readonly string[]) => Promise<void>;
}

export interface FullMergeOptions extends TreeMergeOptions {
  /** Default `HEAD` and `theirs`. */
  readonly labels?: MergeLabels;
  /** `merge.conflictStyle` (`zdiff3` is written as `diff3`). Default `merge`. */
  readonly style?: MergeStyle;
  /** Default `true` (git's `merge.renames`). */
  readonly renames?: boolean;
  /** `merge.renameLimit`; default 7000. */
  readonly renameLimit?: number;
}

/** A path the merge could not settle: git's index stages for it and what the working tree gets. */
export interface MergeConflict {
  readonly path: RelPath;
  readonly kind: ConflictKind;
  readonly base?: TreeFile;
  readonly ours?: TreeFile;
  readonly theirs?: TreeFile;
  /**
   * The working tree's file: the text with conflict markers (`bytes`), or one version as it is (`oid`); `null`: none
   * (the old name of a file both sides renamed differently, only in the index's stage 1).
   */
  readonly worktree: { readonly bytes: Uint8Array; readonly mode: string } | { readonly oid: string; readonly mode: string } | null;
  /** Conflict regions in `worktree.bytes` (content conflicts only). */
  readonly hunks?: number;
}

export interface FullMergeResult {
  /** Every file that merged (stage 0), by path; conflicted paths are not here. */
  readonly files: Map<RelPath, TreeFile>;
  /** Blobs the merge made (merged texts, files with markers) that are not stored yet, by id ({@link storeMergeBlobs}). */
  readonly blobs: Map<string, Uint8Array>;
  /** By path. */
  readonly conflicts: readonly MergeConflict[];
  /** git's `CONFLICT (…)` and `Auto-merging` lines, in path order. */
  readonly messages: readonly string[];
  /** Paths of `ours` the result changes (added, changed, removed or conflicted), for the working tree. */
  readonly touched: ReadonlySet<RelPath>;
}

/** Reads blobs, downloading the missing ones in one go first. */
async function blobs(o: TreeMergeOptions, oids: Iterable<string>): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  const read = async (oid: string) => (await iso.readBlob({ fs: o.store.fs, dir: DIR, gitdir: GITDIR, cache: o.store.cache, oid })).blob;
  const missing: string[] = [];
  for (const oid of new Set(oids)) {
    try {
      out.set(oid, await read(oid));
    } catch (e) {
      if (!isNotFound(e)) throw e;
      missing.push(oid);
    }
  }
  if (missing.length > 0 && o.fetchMissing) await o.fetchMissing(missing);
  for (const oid of missing) {
    try {
      out.set(oid, await read(oid));
    } catch (e) {
      if (!isNotFound(e)) throw e;
      throw new GitEditError('NOT_FOUND', 'Some versions of the files are not in the browser yet. Connect to the internet and try again.', {
        retryable: true,
        details: { reason: 'not-downloaded', oid },
      });
    }
  }
  return out;
}

const isRegular = (mode: string) => mode === '100644' || mode === '100755';

/** One side's renames of the files the other side changed or deleted: the old path to the new one. */
async function sideRenames(
  o: FullMergeOptions,
  side: ReadonlyMap<RelPath, TreeChange>,
  other: ReadonlyMap<RelPath, TreeChange>,
): Promise<Map<RelPath, RelPath>> {
  const out = new Map<RelPath, RelPath>();
  const deleted = [...side.values()].filter((c) => c.a && !c.b && other.has(c.path));
  const added = [...side.values()].filter((c) => !c.a && c.b);
  if (deleted.length === 0 || added.length === 0) return out;
  // Exact renames need no contents; the rest are read in one download.
  const addedOids = new Set(added.map((c) => c.b!.oid));
  const inexact = deleted.some((c) => !addedOids.has(c.a!.oid));
  const bytes = inexact ? await blobs(o, [...deleted.map((c) => c.a!.oid), ...added.filter((c) => isRegular(c.b!.mode)).map((c) => c.b!.oid)]) : new Map();
  const candidate = (path: RelPath, f: TreeFile): RenameCandidate => ({
    path,
    oid: f.oid,
    mode: f.mode,
    read: async () => bytes.get(f.oid) ?? (await blobs(o, [f.oid])).get(f.oid)!,
  });
  const r = await detectRenames(
    deleted.map((c) => candidate(c.path, c.a!)),
    added.map((c) => candidate(c.path, c.b!)),
    { limit: o.renameLimit ?? 7000 },
  );
  for (const p of r.pairs) out.set(p.from, p.to);
  return out;
}

/** One path both sides changed (or a rename brought together), with the path each version had. */
interface Plan {
  readonly path: RelPath;
  readonly base?: TreeFile;
  readonly ours?: TreeFile;
  readonly theirs?: TreeFile;
  readonly paths: [RelPath, RelPath, RelPath];
}

/** One side's version where two meet: a file as it is, or a rename merged with the other side's changes first. */
interface Side {
  readonly file?: TreeFile;
  readonly inner?: Plan;
}

/** What one path merges to. */
type Outcome =
  | { readonly kind: 'file'; readonly file: TreeFile; readonly blob?: Uint8Array; readonly autoMerged?: boolean }
  | { readonly kind: 'gone' }
  | { readonly kind: 'conflict'; readonly conflict: MergeConflict; readonly message: string };

/**
 * Merges tree `theirs` into tree `ours` with `base` as the common ancestor (`null`: none), as `git merge` does: a path
 * only one side changed takes that side; a path both changed the same way is kept; a file both changed is merged line
 * by line ({@link mergeContent}); renames are followed ({@link sideRenames}); anything else (changed and deleted,
 * renamed and deleted, renamed to two names, both changed the mode differently, overlapping lines, a binary file) is a
 * conflict with git's stages. Nothing is written ({@link storeMergeBlobs}, {@link writeMergedTree}).
 */
export async function mergeTreesFull(o: FullMergeOptions, base: string | null, ours: string | null, theirs: string | null): Promise<FullMergeResult> {
  const labels = o.labels ?? { ours: 'HEAD', theirs: 'theirs' };
  const [mineList, incomingList] = await Promise.all([diffTreeIds(o.store, base, ours), diffTreeIds(o.store, base, theirs)]);
  const files = await flatTree(o.store, ours);
  const result: FullMergeResult = { files, blobs: new Map(), conflicts: [], messages: [], touched: new Set() };
  if (incomingList.length === 0) return result;
  const mine = new Map(mineList.map((c) => [c.path, c]));
  const incoming = new Map(incomingList.map((c) => [c.path, c]));
  const renames = o.renames !== false;
  const [renOurs, renTheirs] = renames
    ? await Promise.all([sideRenames(o, mine, incoming), sideRenames(o, incoming, mine)])
    : [new Map<RelPath, RelPath>(), new Map<RelPath, RelPath>()];

  // The contents every merge below needs, downloaded at once.
  const plans: Plan[] = [];
  const done = new Set<string>();
  const conflicts: MergeConflict[] = [];
  const messages: { path: string; text: string }[] = [];
  const touched = result.touched as Set<RelPath>;
  const setResult = (path: RelPath, out: Outcome) => {
    const before = files.get(path);
    if (out.kind === 'file') {
      files.set(path, out.file);
      if (out.blob) result.blobs.set(out.file.oid, out.blob);
      if (out.autoMerged) messages.push({ path, text: `Auto-merging ${path}` });
      if (!before || before.oid !== out.file.oid || before.mode !== out.file.mode) touched.add(path);
    } else if (out.kind === 'gone') {
      if (files.delete(path)) touched.add(path);
    } else {
      files.delete(path);
      conflicts.push(out.conflict);
      messages.push({ path, text: out.message });
      touched.add(path);
    }
  };

  // Renamed on both sides, or on one side with the old path changed or deleted on the other.
  const placed = new Set<RelPath>();
  const isAdd = (c: TreeChange | undefined) => !!c && !c.a && !!c.b;
  // Where each side renamed a file to (target -> old path), leaving out files both sides renamed (settled together).
  const oursInto = new Map<RelPath, RelPath>([...renOurs].filter(([from]) => !renTheirs.has(from)).map(([from, to]) => [to, from]));
  const theirsInto = new Map<RelPath, RelPath>([...renTheirs].filter(([from]) => !renOurs.has(from)).map(([from, to]) => [to, from]));
  // Two versions meeting at one path (a rename onto a file the other side added, or both sides renaming different files
  // to one name), as merge-ort settles them: each side's version first (a renamed file merged with the other side's
  // changes to its old path, markers one longer), then an add/add between the two.
  const meets = new Map<RelPath, { ours?: Side; theirs?: Side; notes: string[] }>();
  const meet = (path: RelPath) => {
    let m = meets.get(path);
    if (!m) meets.set(path, (m = { notes: [] }));
    placed.add(path);
    return m;
  };
  for (const [from, toOurs] of renOurs) {
    const toTheirs = renTheirs.get(from);
    const b = mine.get(from)!.a!;
    done.add(`m:${from}`).add(`i:${from}`).add(`m:${toOurs}`);
    if (toTheirs !== undefined) {
      done.add(`i:${toTheirs}`);
      if (toTheirs === toOurs) {
        plans.push({ path: toOurs, base: b, ours: mine.get(toOurs)!.b!, theirs: incoming.get(toTheirs)!.b!, paths: [from, toOurs, toTheirs] });
        placed.add(toOurs);
        continue;
      }
      // rename/rename (1 to 2): the old name keeps the base (stage 1), each new name its side's version, as git does.
      files.delete(toOurs);
      const o2 = mine.get(toOurs)!.b!;
      const t3 = incoming.get(toTheirs)!.b!;
      const note = `CONFLICT (rename/rename): ${from} renamed to ${toOurs} in ${labels.ours} and to ${toTheirs} in ${labels.theirs}.`;
      setResult(from, { kind: 'conflict', conflict: { path: from, kind: 'both-deleted', base: b, worktree: null }, message: note });
      setResult(toOurs, {
        kind: 'conflict',
        conflict: { path: toOurs, kind: 'added-by-us', ours: o2, worktree: { oid: o2.oid, mode: o2.mode } },
        message: note,
      });
      setResult(toTheirs, {
        kind: 'conflict',
        conflict: { path: toTheirs, kind: 'added-by-them', theirs: t3, worktree: { oid: t3.oid, mode: t3.mode } },
        message: note,
      });
      placed.add(toOurs).add(toTheirs);
      continue;
    }
    const t = incoming.get(from)!;
    const o2 = mine.get(toOurs)!.b!;
    const deleted = `CONFLICT (rename/delete): ${from} renamed to ${toOurs} in ${labels.ours}, but deleted in ${labels.theirs}.`;
    if (theirsInto.has(toOurs) || isAdd(incoming.get(toOurs))) {
      const m = meet(toOurs);
      m.ours = t.b ? { inner: { path: toOurs, base: b, ours: o2, theirs: t.b, paths: [from, toOurs, from] } } : { file: o2 };
      if (!t.b) m.notes.push(deleted);
      continue;
    }
    if (!t.b) {
      setResult(toOurs, {
        kind: 'conflict',
        conflict: { path: toOurs, kind: 'deleted-by-them', base: b, ours: o2, worktree: { oid: o2.oid, mode: o2.mode } },
        message: deleted,
      });
      placed.add(toOurs);
      continue;
    }
    plans.push({ path: toOurs, base: b, ours: o2, theirs: t.b, paths: [from, toOurs, from] });
    placed.add(toOurs);
  }
  for (const [from, toTheirs] of renTheirs) {
    if (renOurs.has(from)) continue;
    const b = incoming.get(from)!.a!;
    done.add(`m:${from}`).add(`i:${from}`).add(`i:${toTheirs}`);
    setResult(from, { kind: 'gone' });
    const m = mine.get(from)!;
    const t3 = incoming.get(toTheirs)!.b!;
    const deleted = `CONFLICT (rename/delete): ${from} renamed to ${toTheirs} in ${labels.theirs}, but deleted in ${labels.ours}.`;
    if (oursInto.has(toTheirs) || isAdd(mine.get(toTheirs))) {
      const mt = meet(toTheirs);
      mt.theirs = m.b ? { inner: { path: toTheirs, base: b, ours: m.b, theirs: t3, paths: [from, from, toTheirs] } } : { file: t3 };
      if (!m.b) mt.notes.push(deleted);
      continue;
    }
    if (!m.b) {
      setResult(toTheirs, {
        kind: 'conflict',
        conflict: { path: toTheirs, kind: 'deleted-by-us', base: b, theirs: t3, worktree: { oid: t3.oid, mode: t3.mode } },
        message: deleted,
      });
      placed.add(toTheirs);
      continue;
    }
    plans.push({ path: toTheirs, base: b, ours: m.b, theirs: t3, paths: [from, from, toTheirs] });
    placed.add(toTheirs);
  }
  // The side that did not rename onto a meeting path added its file there.
  for (const [path, m] of meets) {
    done.add(`m:${path}`).add(`i:${path}`);
    m.ours ??= { file: mine.get(path)!.b! };
    m.theirs ??= { file: incoming.get(path)!.b! };
  }

  // Every other path either side changed.
  for (const t of incoming.values()) {
    if (done.has(`i:${t.path}`)) continue;
    const m = done.has(`m:${t.path}`) ? undefined : mine.get(t.path);
    if (!m) {
      // Only theirs changed it (or ours' change there was a rename's, settled above).
      if (placed.has(t.path)) continue;
      setResult(t.path, t.b ? { kind: 'file', file: t.b } : { kind: 'gone' });
      continue;
    }
    plans.push({
      path: t.path,
      ...(t.a ? { base: t.a } : {}),
      ...(m.b ? { ours: m.b } : {}),
      ...(t.b ? { theirs: t.b } : {}),
      paths: [t.path, t.path, t.path],
    });
  }

  // Both sides changed these: download what the content merges need, then settle each.
  const contentOf = (p: Plan) => !!p.ours && !!p.theirs && isRegular(p.ours.mode) && isRegular(p.theirs.mode) && p.ours.oid !== p.theirs.oid;
  const sides = [...meets.values()].flatMap((m) => [m.ours!, m.theirs!]);
  const need = [...plans, ...sides.flatMap((x) => (x.inner ? [x.inner] : []))]
    .filter(contentOf)
    .flatMap((p) => [p.ours!.oid, p.theirs!.oid, ...(p.base && isRegular(p.base.mode) ? [p.base.oid] : [])]);
  const bytes = need.length > 0 ? await blobs(o, need) : new Map<string, Uint8Array>();
  const style = o.style ?? 'merge';
  for (const p of plans) setResult(p.path, await settle(p, bytes, labels, style));
  if (meets.size > 0) {
    // Each side's version where two meet (a merge inside the merge, so its markers are one longer: `<<<<<<<<`) ...
    const versionOf = async (x: Side): Promise<TreeFile | undefined> => {
      if (x.file) return x.file;
      const out = await settle(x.inner!, bytes, labels, style, 8);
      if (out.kind === 'gone') return undefined;
      if (out.kind === 'file') {
        if (out.blob) {
          result.blobs.set(out.file.oid, out.blob);
          bytes.set(out.file.oid, out.blob);
        }
        return out.file;
      }
      const w = out.conflict.worktree;
      if (w && 'bytes' in w) {
        const oid = await blobId(w.bytes);
        result.blobs.set(oid, w.bytes);
        bytes.set(oid, w.bytes);
        return { oid, mode: w.mode };
      }
      return w ? { oid: w.oid, mode: w.mode } : undefined;
    };
    const outer: { plan: Plan; notes: string[] }[] = [];
    for (const [path, m] of meets) {
      const [ours2, theirs2] = [await versionOf(m.ours!), await versionOf(m.theirs!)];
      outer.push({ plan: { path, ...(ours2 ? { ours: ours2 } : {}), ...(theirs2 ? { theirs: theirs2 } : {}), paths: [path, path, path] }, notes: m.notes });
    }
    // ... then the two as an add/add.
    const missing = outer.filter((x) => contentOf(x.plan)).flatMap((x) => [x.plan.ours!.oid, x.plan.theirs!.oid].filter((id) => !bytes.has(id)));
    if (missing.length > 0) for (const [id, b] of await blobs(o, missing)) bytes.set(id, b);
    for (const { plan, notes } of outer) {
      for (const text of notes) messages.push({ path: plan.path, text });
      setResult(plan.path, await settle(plan, bytes, labels, style));
    }
  }

  // A file where the other side now has a folder (or the other way round) cannot be in one tree.
  const all = new Set<string>([...files.keys(), ...conflicts.map((c) => c.path)]);
  for (const path of all) {
    for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) {
      const folder = path.slice(0, at);
      if (all.has(folder))
        throw new GitEditError(
          'UNSUPPORTED',
          `${folder} is a file on one branch and a folder on the other. The browser cannot merge that: use the desktop app.`,
          {
            details: { reason: 'web-file-folder', path: folder },
          },
        );
    }
  }
  conflicts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  (result as { conflicts: readonly MergeConflict[] }).conflicts = conflicts;
  (result as { messages: readonly string[] }).messages = messages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((m) => m.text);
  return result;
}

/** One path both sides changed (or a rename brought together): the merged file, or the conflict git records. */
async function settle(p: Plan, bytes: ReadonlyMap<string, Uint8Array>, labels: MergeLabels, style: MergeStyle, markerSize?: number): Promise<Outcome> {
  const { path, base, ours, theirs } = p;
  const stages = { ...(base ? { base } : {}), ...(ours ? { ours } : {}), ...(theirs ? { theirs } : {}) };
  const kind = conflictKindOfStages({ 1: base, 2: ours, 3: theirs });
  if (!ours && !theirs) return { kind: 'gone' };
  if (ours && theirs && ours.oid === theirs.oid && ours.mode === theirs.mode) return { kind: 'file', file: ours };
  if (!ours || !theirs) {
    // Changed on one side, deleted on the other: git keeps the changed version in the working tree.
    const kept = (ours ?? theirs)!;
    if (base && kept.oid === base.oid && kept.mode === base.mode) return { kind: 'gone' };
    const deletedIn = ours ? labels.theirs : labels.ours;
    const changedIn = ours ? labels.ours : labels.theirs;
    return {
      kind: 'conflict',
      conflict: { path, kind, ...stages, worktree: { oid: kept.oid, mode: kept.mode } },
      message: `CONFLICT (modify/delete): ${path} deleted in ${deletedIn} and modified in ${changedIn}.`,
    };
  }
  if (base && ours.oid === base.oid && ours.mode === base.mode) return { kind: 'file', file: theirs };
  if (base && theirs.oid === base.oid && theirs.mode === base.mode) return { kind: 'file', file: ours };
  const baseMode = base?.mode;
  const mode = ours.mode === theirs.mode ? ours.mode : ours.mode === baseMode ? theirs.mode : theirs.mode === baseMode ? ours.mode : null;
  const what = base ? 'content' : 'add/add';
  if (mode === null || !isRegular(ours.mode) || !isRegular(theirs.mode)) {
    // Links and submodules have no lines to merge; a file both made executable or not differently neither.
    return {
      kind: 'conflict',
      conflict: { path, kind, ...stages, worktree: { oid: ours.oid, mode: ours.mode } },
      message: mode === null ? `CONFLICT (mode): ${path} changed its mode differently on both sides.` : `CONFLICT (${what}): Merge conflict in ${path}`,
    };
  }
  if (ours.oid === theirs.oid) return { kind: 'file', file: { oid: ours.oid, mode } };
  const renamed = p.paths[0] !== p.paths[1] || p.paths[1] !== p.paths[2];
  const at = (label: string | undefined, i: number) => (label === undefined ? undefined : renamed ? `${label}:${p.paths[i]}` : label);
  const lb = at(labels.base, 0);
  const r = mergeContent(base && isRegular(base.mode) ? bytes.get(base.oid)! : null, bytes.get(ours.oid)!, bytes.get(theirs.oid)!, {
    labels: { ours: at(labels.ours, 1)!, theirs: at(labels.theirs, 2)!, ...(lb !== undefined ? { base: lb } : {}) },
    style,
    ...(markerSize !== undefined ? { markerSize } : {}),
  });
  if (r.kind === 'clean') {
    const oid = await blobId(r.bytes);
    return { kind: 'file', file: { oid, mode }, blob: r.bytes, autoMerged: true };
  }
  if (r.kind === 'binary')
    return {
      kind: 'conflict',
      conflict: { path, kind, ...stages, worktree: { oid: ours.oid, mode: ours.mode } },
      message: `CONFLICT (${what}): Merge conflict in ${path}`,
    };
  return {
    kind: 'conflict',
    conflict: { path, kind, ...stages, worktree: { bytes: r.bytes, mode }, hunks: r.hunks },
    message: `CONFLICT (${what}): Merge conflict in ${path}`,
  };
}

const blobId = async (bytes: Uint8Array) => (await iso.hashBlob({ object: bytes })).oid;

/** Stores the blobs the merge made (merged texts), so that its tree and index can name them. */
export async function storeMergeBlobs(store: ObjectStore, r: FullMergeResult): Promise<void> {
  for (const blob of r.blobs.values()) {
    await iso.writeBlob({ fs: store.fs, dir: DIR, gitdir: GITDIR, blob });
  }
}

/** Writes the merged tree of a merge without conflicts (its blobs too) and returns its id. */
export async function writeMergedTree(store: ObjectStore, r: FullMergeResult, ours: string | null): Promise<string> {
  await storeMergeBlobs(store, r);
  return (await writeTreeOf(store, r.files, ours)).oid;
}

export interface TreeMergeResult {
  /** The merged tree, written; `null` when there are conflicts. */
  readonly tree: string | null;
  /** Paths both sides changed in ways that do not combine. */
  readonly conflicts: readonly RelPath[];
}

/**
 * Merges tree `theirs` into tree `ours` ({@link mergeTreesFull}) and writes the merged tree when there are no
 * conflicts: a pull's merge and each commit of its rebase.
 */
export async function mergeTrees(o: TreeMergeOptions, base: string | null, ours: string | null, theirs: string | null): Promise<TreeMergeResult> {
  let r: FullMergeResult;
  try {
    r = await mergeTreesFull(o, base, ours, theirs);
  } catch (e) {
    if (e instanceof GitEditError && e.details?.['reason'] === 'web-file-folder') return { tree: null, conflicts: [e.details['path'] as RelPath] };
    throw e;
  }
  if (r.conflicts.length > 0) return { tree: null, conflicts: r.conflicts.map((c) => c.path) };
  if (r.touched.size === 0) return { tree: ours, conflicts: [] };
  return { tree: await writeMergedTree(o.store, r, ours), conflicts: [] };
}
