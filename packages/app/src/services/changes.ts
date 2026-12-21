import type { ChangeEntry } from './types';

/**
 * Whether staging an unstaged row puts something in this repository's commit: a linked repository (submodule) with
 * only edits inside it, at the commit it points at, has nothing (those edits are its own repository's), so Commit all,
 * Stage all and the suggested message leave it out; its row stays (FR-GIT-01, FR-GIT-02). One whose folder was
 * deleted (`D`) changes this repository.
 */
export function commitsSomething(e: Pick<ChangeEntry, 'linkedRepository' | 'status'>): boolean {
  return !e.linkedRepository || e.linkedRepository.newCommits || e.status === 'D';
}
