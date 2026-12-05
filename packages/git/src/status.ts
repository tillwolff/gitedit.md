import type { StatusEntry } from './types';

/** The five status letters of the design (PageTree, Changes, Compare, Merge). */
export type GitStatusLetter = 'M' | 'A' | 'D' | 'R' | 'U';

/** Tooltip names used by the design: Modified, Added, Deleted, Renamed, Conflicted. */
export const STATUS_LETTER_LABEL: Readonly<Record<GitStatusLetter, string>> = Object.freeze({
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  U: 'Conflicted',
});

/**
 * Collapses a porcelain entry to the one letter the UI shows. Precedence: conflicted > renamed > added > deleted >
 * modified. Untracked files count as added. Returns `null` for clean/ignored entries.
 */
export function statusLetter(e: StatusEntry): GitStatusLetter | null {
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

/** `true` if the entry has staged changes. */
export function hasStagedChanges(e: StatusEntry): boolean {
  return e.kind === 'tracked' && e.index !== 'unmodified';
}

/** `true` if the entry has unstaged working-tree changes (including untracked files). */
export function hasUnstagedChanges(e: StatusEntry): boolean {
  return e.kind === 'untracked' || (e.kind === 'tracked' && e.worktree !== 'unmodified');
}
