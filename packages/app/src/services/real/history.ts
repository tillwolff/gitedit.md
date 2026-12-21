import { shortOid } from '@gitedit/text';
import { basename, GitEditError, type RelPath } from '@gitedit/platform';
import type { CommitInfo } from '@gitedit/git';
import type { PageHistoryEntry, PageHistoryView } from '../types';
import type { GitCore } from './gitState';

/**
 * Page history (FR-GIT-08; History board): commits touching the page with `git log --follow`, renames noted on the
 * commit that renamed the file ("renamed from docs/deploy.md"; a move not committed yet on the pending entry, the walk
 * then starts at the page's name at HEAD), paged with the host's cursor; the pending
 * "Uncommitted changes" entry comes first on the first page when the page is staged, changed or new (an open page's
 * edits are on disk, D-36). Time travel (`pages.atRevision`) and restore (`pages.restoreRevision`, a planned and undoable workspace
 * edit) live in the pages module and reuse the same `--follow` walk in the workspace worker (FR-GIT-09).
 */
const HISTORY_PAGE = 30;

export async function pageHistory(core: GitCore, path: RelPath, o: { readonly cursor?: string | null; readonly limit?: number }): Promise<PageHistoryView> {
  const id = core.repoId();
  const h = core.host();
  const limit = Math.max(1, Math.min(o.limit ?? HISTORY_PAGE, 500));
  const first = !o.cursor;
  const snap = core.snapshot();
  // git ignores `--skip` together with `--follow` (it skips before following), so pages are cut here from one
  // walk of `offset + limit + 1` commits; the cursor is that offset.
  const offset = o.cursor ? Number(o.cursor) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw new GitEditError('INVALID_ARGUMENT', 'Invalid history cursor.');
  const [walk, status] = await Promise.all([
    snap && snap.head.oid === null
      ? Promise.resolve({ items: [] as CommitInfo[], cursor: null })
      : h.gitLog(id, { rev: 'HEAD', paths: [path], follow: true, nameStatus: true, limit: offset + limit + 1 }),
    first ? h.gitStatus(id, { pathspec: [path] }) : Promise.resolve([]),
  ]);
  const all = walk.items;
  const items = all.slice(offset, offset + limit + 1);
  const cursor = all.length > offset + limit ? String(offset + limit) : null;
  const entries: PageHistoryEntry[] = items.slice(0, limit).map((c, i) => {
    const at = c.pathAtCommit ?? path;
    const rename = c.changes?.find((ch) => ch.status === 'R' && ch.path === at && ch.oldPath);
    const older = items[i + 1]?.pathAtCommit;
    const renamedFrom = rename?.oldPath ?? (older && older !== at ? older : undefined);
    return {
      kind: 'commit',
      sha: c.oid,
      shortSha: shortOid(c.oid),
      subject: c.subject,
      authorName: c.author.name,
      date: c.author.date,
      pathAtCommit: at,
      ...(renamedFrom ? { renamedFrom } : {}),
    };
  });
  if (first) {
    const e = status.find((s) => s.path === path);
    let pending: string | null = null;
    if (e?.kind === 'untracked') pending = 'New in the working tree, not committed yet';
    else if (e?.kind === 'unmerged') pending = 'Conflicted in the merge in progress';
    else if (e && e.kind === 'tracked' && e.index !== 'unmodified')
      pending = e.worktree !== 'unmodified' ? 'Staged and changed in the working tree' : 'Staged in the working tree';
    else if (e && e.kind === 'tracked' && e.worktree !== 'unmodified') pending = 'Changed in the working tree';
    // A move staged and not committed yet: the walk starts at the page's name at HEAD (the git layer follows the rename).
    const movedFrom = all[0]?.pathAtCommit;
    if (pending)
      entries.unshift({
        kind: 'uncommitted',
        subject: 'Uncommitted changes',
        pathAtCommit: path,
        pendingSummary: pending,
        ...(movedFrom && movedFrom !== path ? { renamedFrom: movedFrom } : {}),
      });
    if (entries.length === 0) {
      const exists = await h.fsStat(id, path).catch(() => null);
      if (!exists) throw new GitEditError('NOT_FOUND', `${basename(path)} is not in the repository.`, { details: { path } });
    }
  }
  return { path, title: core.titleOf(path), entries, cursor };
}
