import { useEffect } from 'react';
import { useQuery, useServices } from '../../services/context';
import { longDate } from '../../services/format';

/**
 * What one commit changed (FR-GIT-17): a compare session of its first parent against the commit (`parentOf` →
 * `commit`; the root commit against the empty tree), limited to the docs root like every comparison. Merge commits are
 * therefore shown against their first parent. The session is closed when the commit changes or the screen goes.
 */
export function useCommitChanges(sha: string) {
  const services = useServices();
  const session = useQuery(
    () => services.compare.open({ base: { kind: 'parentOf', sha }, compare: { kind: 'commit', sha } }),
    [sha],
    (i) => i.scope === 'compare',
  );
  const id = session.status === 'ready' ? session.value.id : null;
  useEffect(() => {
    if (!id) return;
    return () => void services.compare.close(id).catch(() => {});
  }, [services, id]);
  return session;
}

/** `Sep 24, 2026 at 10:42` (UTC, like every date in the app). */
export function commitTime(iso: string): string {
  const d = new Date(iso);
  return `${longDate(iso)} at ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}
