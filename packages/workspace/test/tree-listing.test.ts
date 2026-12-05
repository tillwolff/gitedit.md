import { describe, expect, it } from 'vitest';
import type { StatusEntry } from '@gitedit/git';
import { ATOMIC_TEMP_PREFIX, ATOMIC_TEMP_SUFFIX, type RelPath } from '@gitedit/platform';
import { listRepository } from '../src/index';

/** A GitPort answering with fixed index entries and status lines (what `ls-files -s` and `status` would report). */
function gitWith(index: readonly RelPath[], status: readonly StatusEntry[]) {
  return {
    async *indexEntries() {
      for (const path of index) yield { path, oid: 'a'.repeat(40), mode: '100644', stage: 0 as const };
    },
    status: async () => [...status],
  };
}

const untracked = (path: RelPath): StatusEntry => ({ path, kind: 'untracked', index: 'unmodified', worktree: 'unmodified' });

describe('listRepository', () => {
  it('leaves out the temp file of an atomic write in flight, also in a subfolder; untracked files are listed', async () => {
    // A listing taken while a page is written sees the write's temp file as untracked: the tree would show it for a
    // moment, and the file list holding it makes every checked page out of date.
    const temp = `${ATOMIC_TEMP_PREFIX}0a1b2c3d4e5f${ATOMIC_TEMP_SUFFIX}`;
    const git = gitWith(['docs/README.md', 'docs/style-guide/links.md'], [untracked(temp), untracked(`docs/style-guide/${temp}`), untracked('docs/new.md')]);
    const listing = await listRepository(git);
    expect(listing.files.map((f) => f.path)).toEqual(['docs/README.md', 'docs/new.md', 'docs/style-guide/links.md']);
    expect(listing.byPath.has(`docs/style-guide/${temp}`)).toBe(false);
  });

  it('lists files whose names only look like temp files', async () => {
    const names = ['docs/.~gitedit-notes.md', 'docs/gitedit-0a1b.tmp', 'docs/.~gitedit-0a1b.tmp/inside.md'];
    const listing = await listRepository(gitWith([], names.map(untracked)));
    expect(listing.files.map((f) => f.path)).toEqual(names.slice().sort());
  });
});
