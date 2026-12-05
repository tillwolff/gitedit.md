import type { RelPath } from '@gitedit/platform';
import type { ExistsAnswer } from '@gitedit/workspace';
import { basenameOf, dirnameOf, editDistance, extOf, stemOf } from './util';

/**
 * Existence lookups over the repository file list (FR-CHECK-10), built once per `files` array and cached. The
 * answers follow the link index (`@gitedit/workspace`): exact match first, a folder, then a differently-cased twin
 * (Q-17 case mismatch).
 */
export interface FileTables {
  readonly all: ReadonlySet<RelPath>;
  readonly dirs: ReadonlySet<RelPath>;
  readonly lower: ReadonlyMap<string, { readonly path: RelPath; readonly dir: boolean }>;
  /** Base name → paths. */
  readonly byBasename: ReadonlyMap<string, readonly RelPath[]>;
  /** Folder → files directly inside. */
  readonly byDir: ReadonlyMap<RelPath, readonly RelPath[]>;
}

const cache = new WeakMap<readonly RelPath[], FileTables>();

export function fileTables(files: readonly RelPath[]): FileTables {
  let t = cache.get(files);
  if (t) return t;
  const all = new Set<RelPath>(files);
  const dirs = new Set<RelPath>(['']);
  const lower = new Map<string, { path: RelPath; dir: boolean }>();
  const byBasename = new Map<string, RelPath[]>();
  const byDir = new Map<RelPath, RelPath[]>();
  for (const p of files) {
    if (!lower.has(p.toLowerCase())) lower.set(p.toLowerCase(), { path: p, dir: false });
    const base = basenameOf(p);
    (byBasename.get(base) ?? byBasename.set(base, []).get(base)!).push(p);
    const dir = dirnameOf(p);
    (byDir.get(dir) ?? byDir.set(dir, []).get(dir)!).push(p);
    for (let d = dir; ; d = dirnameOf(d)) {
      if (dirs.has(d)) break;
      dirs.add(d);
      if (!lower.has(d.toLowerCase())) lower.set(d.toLowerCase(), { path: d, dir: true });
      if (d === '') break;
    }
  }
  t = { all, dirs, lower, byBasename, byDir };
  cache.set(files, t);
  return t;
}

/** The existence callback for `resolveHref`, with `self` (the page being checked) always existing. */
export function existsIn(t: FileTables, self: RelPath): (p: RelPath) => ExistsAnswer {
  return (p) => {
    if (p === self || t.all.has(p)) return true;
    if (t.dirs.has(p)) return 'dir';
    if (self.toLowerCase() === p.toLowerCase()) return { caseMismatch: self };
    const twin = t.lower.get(p.toLowerCase());
    if (twin) return twin.dir ? { caseMismatch: twin.path, dir: true } : { caseMismatch: twin.path };
    return false;
  };
}

/**
 * An unambiguous near match for a missing file (fix "Change to …"): the only file with the same name elsewhere, the
 * only file in the same folder (same extension) within edit distance 2 of the name, the only one whose name starts
 * with the missing name (`hotfix.md` → `hotfix-process.md`), or the only path within edit distance 2. `null` if
 * there is none or several candidates tie.
 */
export function closestFile(t: FileTables, missing: RelPath): RelPath | null {
  // The same missing target is usually linked from several pages: remember the answer per file list.
  let memo = closestMemo.get(t);
  if (!memo) closestMemo.set(t, (memo = new Map()));
  const known = memo.get(missing);
  if (known !== undefined) return known;
  const found = searchClosest(t, missing);
  if (memo.size > 10_000) memo.clear();
  memo.set(missing, found);
  return found;
}

const closestMemo = new WeakMap<FileTables, Map<RelPath, RelPath | null>>();

function searchClosest(t: FileTables, missing: RelPath): RelPath | null {
  const base = basenameOf(missing);
  const ext = extOf(missing);
  const sameExt = (p: RelPath) => extOf(p) === ext;
  const sameName = (t.byBasename.get(base) ?? []).filter((p) => p !== missing);
  if (sameName.length === 1) return sameName[0]!;
  if (sameName.length > 1) return null;
  const siblings = (t.byDir.get(dirnameOf(missing)) ?? []).filter(sameExt);
  const unique = (scored: readonly { p: RelPath; d: number }[]): RelPath | null => {
    if (scored.length === 0) return null;
    const best = Math.min(...scored.map((s) => s.d));
    const top = scored.filter((s) => s.d === best);
    return top.length === 1 ? top[0]!.p : null;
  };
  const near = unique(siblings.map((p) => ({ p, d: editDistance(basenameOf(p).toLowerCase(), base.toLowerCase(), 2) })).filter((s) => s.d <= 2));
  if (near) return near;
  const stem = stemOf(missing).toLowerCase();
  if (stem.length >= 3) {
    const prefixed = siblings.filter((p) => stemOf(p).toLowerCase().startsWith(stem));
    if (prefixed.length === 1) return prefixed[0]!;
  }
  const candidates: { p: RelPath; d: number }[] = [];
  for (const p of t.all) {
    if (!sameExt(p) || Math.abs(p.length - missing.length) > 2) continue;
    const d = editDistance(p, missing, 2);
    if (d <= 2) candidates.push({ p, d });
  }
  return unique(candidates);
}
