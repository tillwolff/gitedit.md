import { isAtomicTempName, throwIfAborted, type RelPath } from '@gitedit/platform';
import type { GitStatusLetter, StatusEntry } from '@gitedit/git';
import type { GitPort } from '../workspace';

/**
 * The repository file listing (IMPLEMENTATION 3.8 ".gitignore"): on desktop the authoritative
 * `git ls-files --cached --others --exclude-standard`, here composed from the GitPort as index entries
 * (`ls-files -s`, with blob OIDs) plus untracked files from `status --untracked-files=all` (ignored files are never
 * reported). Files that need a disk read (dirty, untracked, conflicted) carry `oid: null`. The temp file of an atomic
 * write in flight is untracked for git but never listed: a listing taken during a page write would otherwise show it
 * for a moment (in the tree, and as a new file list that makes checked pages out of date).
 */
export interface ListedFile {
  readonly path: RelPath;
  /** Blob OID whose content equals the working tree (clean or staged-only), else `null` (read from disk). */
  readonly oid: string | null;
  /** The index (or HEAD) blob, also for dirty files (e.g. to read a deleted file's metadata). */
  readonly indexOid: string | null;
  readonly mode: string | null;
  readonly status: GitStatusLetter | null;
  /** Missing from the working tree (deleted, staged or not). Not shown in the tree; counted in the change summary. */
  readonly deleted: boolean;
}

export interface RepoListing {
  /** Sorted by path (code units). */
  readonly files: readonly ListedFile[];
  readonly byPath: ReadonlyMap<RelPath, ListedFile>;
  readonly status: readonly StatusEntry[];
}

/**
 * Collapses a porcelain entry to the one letter the UI shows (same rules as `@gitedit/git` `statusLetter`, which the
 * workspace may not import as a value: layering allows git *types* only). Conflicted > renamed > added > deleted >
 * modified; untracked counts as added.
 */
export function letterOf(e: StatusEntry): GitStatusLetter | null {
  if (e.kind === 'unmerged' || e.index === 'unmerged' || e.worktree === 'unmerged') return 'U';
  if (e.kind === 'ignored') return null;
  if (e.kind === 'untracked') return 'A';
  const sides = [e.index, e.worktree];
  if (sides.includes('renamed') || sides.includes('copied')) return 'R';
  if (e.index === 'added') return 'A';
  if (sides.includes('deleted')) return 'D';
  if (sides.includes('modified') || sides.includes('type-changed')) return 'M';
  return null;
}

/** Lists every non-ignored file of the repository (or below `prefix`) with OIDs and status letters. */
export async function listRepository(git: Pick<GitPort, 'indexEntries' | 'status'>, o: { prefix?: RelPath; signal?: AbortSignal } = {}): Promise<RepoListing> {
  const prefix = o.prefix ?? '';
  const statusPromise = git.status({ ...(prefix ? { pathspec: [prefix] } : {}), ...(o.signal ? { signal: o.signal } : {}) });
  // Awaited below; a failure while the index is still read (or after an abort there) is not an unhandled rejection.
  statusPromise.catch(() => {});
  const index = new Map<RelPath, { oid: string; mode: string; conflicted: boolean }>();
  for await (const e of git.indexEntries(prefix || undefined)) {
    const path = e.path.normalize('NFC');
    if (e.mode === '160000') continue; // submodules are not files (FR-REPO-13: not recursed into)
    const prev = index.get(path);
    if (e.stage === 0) index.set(path, { oid: e.oid, mode: e.mode, conflicted: false });
    else index.set(path, { oid: e.stage === 2 || !prev ? e.oid : prev.oid, mode: e.mode, conflicted: true });
  }
  throwIfAborted(o.signal);
  const status = await statusPromise;
  const byStatus = new Map<RelPath, StatusEntry>();
  for (const s of status) byStatus.set(s.path.normalize('NFC'), s);

  const files = new Map<RelPath, ListedFile>();
  for (const [path, e] of index) {
    const s = byStatus.get(path);
    const letter = s ? letterOf(s) : null;
    const deleted = s !== undefined && s.kind === 'tracked' && s.worktree === 'deleted';
    const dirty = e.conflicted || (s !== undefined && (s.kind === 'unmerged' || (s.kind === 'tracked' && s.worktree !== 'unmodified')));
    files.set(path, { path, oid: dirty ? null : e.oid, indexOid: e.oid, mode: e.mode, status: e.conflicted ? 'U' : letter, deleted });
  }
  for (const [path, s] of byStatus) {
    if (files.has(path) || s.kind === 'ignored') continue;
    if (s.kind === 'untracked') {
      if (isAtomicTempName(path.slice(path.lastIndexOf('/') + 1))) continue;
      files.set(path, { path, oid: null, indexOid: null, mode: null, status: 'A', deleted: false });
    } else if (s.kind === 'tracked' && s.index === 'deleted') {
      // `git rm`: gone from the index and the working tree; HEAD still has it.
      files.set(path, { path, oid: null, indexOid: s.headOid ?? null, mode: null, status: 'D', deleted: true });
    } else if (s.kind === 'unmerged') {
      files.set(path, { path, oid: null, indexOid: null, mode: null, status: 'U', deleted: false });
    }
  }
  const sorted = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: sorted, byPath: files, status };
}
