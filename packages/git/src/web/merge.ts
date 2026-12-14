// oxlint-disable-next-line typescript/triple-slash-reference -- diff3 ships no types; the reference brings them into every program that compiles this file (apps/web too)
/// <reference path="./diff3.d.ts" />
/**
 * Three-way merges for the web engine's pull (D-12; IMPLEMENTATION 3.7 "rebase: linear cherry-pick"): of one file's
 * text (`diff3`, the merge isomorphic-git uses too) and of whole trees, path by path, on a sparse partial clone. Only
 * files both sides changed need their contents, and only those are downloaded (`fetchMissing`).
 *
 * What it does not do yet (the merge and conflict screens on the web come later, docs/specs/web-git-parity.md): it
 * detects no renames (a page renamed on one side and edited on the other is a conflict here, where git merges it), and
 * a conflict is reported, never written into the files: the caller leaves the repository as it was.
 */
import diff3Merge from 'diff3';
import * as iso from 'isomorphic-git';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { diffTreeIds, DIR, flatTree, GITDIR, isNotFound, writeTreeOf, type ObjectStore, type TreeFile } from './objects';

const LINES = /[^\n]*\n|[^\n]+$/g;

/** git's test for binary content: a NUL in the first 8,000 bytes. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Merges the changes from `base` to `ours` and from `base` to `theirs` (`null`: the file does not exist there; both
 * sides adding a file merge against an empty one). `null` when they overlap, or when a binary file changed on both
 * sides differently.
 */
export function mergeText(base: Uint8Array | null, ours: Uint8Array, theirs: Uint8Array): Uint8Array | null {
  const b = base ?? new Uint8Array(0);
  if (same(ours, theirs)) return ours;
  if (same(b, ours)) return theirs;
  if (same(b, theirs)) return ours;
  if (looksBinary(b) || looksBinary(ours) || looksBinary(theirs)) return null;
  // Lines of bytes, not of decoded text: a BOM, Latin-1 or any other encoding comes out exactly as it went in.
  const lines = (x: Uint8Array) => toByteString(x).match(LINES) ?? [];
  let out = '';
  for (const block of diff3Merge(lines(ours), lines(b), lines(theirs))) {
    if ('conflict' in block) return null;
    out += block.ok.join('');
  }
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

/** One UTF-16 unit per byte (0 to 255), so `\n` still splits lines and every byte round-trips. */
function toByteString(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
}

export interface TreeMergeOptions {
  readonly store: ObjectStore;
  /** Downloads blobs this partial clone lacks; absent or failing, a merge that needs one fails with `NOT_FOUND`. */
  readonly fetchMissing?: (oids: readonly string[]) => Promise<void>;
}

export interface TreeMergeResult {
  /** The merged tree, written; `null` when there are conflicts. */
  readonly tree: string | null;
  /** Paths both sides changed in ways that do not combine. */
  readonly conflicts: readonly RelPath[];
}

async function blobs(o: TreeMergeOptions, oids: readonly string[]): Promise<Map<string, Uint8Array>> {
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

/**
 * Merges tree `theirs` into tree `ours` with `base` as the common ancestor (`null`: none), as git's three-way merge
 * does for files: a path only one side changed takes that side; a path both changed the same way is kept; a file both
 * changed is merged line by line ({@link mergeText}); anything else (changed and deleted, file and folder, both changed
 * the mode differently, overlapping lines) is a conflict. The merged tree is written only when there are none.
 */
export async function mergeTrees(o: TreeMergeOptions, base: string | null, ours: string | null, theirs: string | null): Promise<TreeMergeResult> {
  const [mine, incoming] = await Promise.all([diffTreeIds(o.store, base, ours), diffTreeIds(o.store, base, theirs)]);
  if (incoming.length === 0) return { tree: ours, conflicts: [] };
  const mineBy = new Map(mine.map((c) => [c.path, c]));
  const files = await flatTree(o.store, ours);
  const conflicts: RelPath[] = [];
  const toMerge: { path: RelPath; base?: TreeFile; ours: TreeFile; theirs: TreeFile }[] = [];
  for (const t of incoming) {
    const m = mineBy.get(t.path);
    if (!m) {
      if (t.b) files.set(t.path, t.b);
      else files.delete(t.path);
      continue;
    }
    // Both sides changed this path.
    if (m.b?.oid === t.b?.oid && m.b?.mode === t.b?.mode) continue;
    if (!m.b || !t.b) {
      conflicts.push(t.path);
      continue;
    }
    const baseMode = t.a?.mode;
    const mode = m.b.mode === t.b.mode ? m.b.mode : m.b.mode === baseMode ? t.b.mode : t.b.mode === baseMode ? m.b.mode : null;
    if (mode === null) {
      conflicts.push(t.path);
      continue;
    }
    if (m.b.oid === t.b.oid) {
      files.set(t.path, { oid: m.b.oid, mode });
      continue;
    }
    // Links and submodules have no lines to merge.
    if (mode === '160000' || mode === '120000') {
      conflicts.push(t.path);
      continue;
    }
    toMerge.push({ path: t.path, ...(t.a ? { base: t.a } : {}), ours: { oid: m.b.oid, mode }, theirs: t.b });
  }
  if (toMerge.length > 0) {
    const bytes = await blobs(
      o,
      toMerge.flatMap((x) => [x.ours.oid, x.theirs.oid, ...(x.base ? [x.base.oid] : [])]),
    );
    for (const x of toMerge) {
      const merged = mergeText(x.base ? bytes.get(x.base.oid)! : null, bytes.get(x.ours.oid)!, bytes.get(x.theirs.oid)!);
      if (!merged) {
        conflicts.push(x.path);
        continue;
      }
      const oid = await iso.writeBlob({ fs: o.store.fs, dir: DIR, gitdir: GITDIR, blob: merged });
      files.set(x.path, { oid, mode: x.ours.mode });
    }
  }
  // A file where the other side now has a folder (or the other way round) cannot be in one tree.
  for (const path of files.keys()) {
    for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) {
      const folder = path.slice(0, at) as RelPath;
      if (files.has(folder)) conflicts.push(folder);
    }
  }
  if (conflicts.length > 0) return { tree: null, conflicts: [...new Set(conflicts)].sort() };
  return { tree: (await writeTreeOf(o.store, files, ours)).oid, conflicts: [] };
}
