import { InfoNote } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { draftTimeLabel } from '../../services/format';
import type { PageDraftCompareView, RepoPath } from '../../services/types';
import { PageDiffCompare } from '../../components/compare/CompareDialog';

/**
 * The selected page draft in the recovery dialog (NFR-05, D-28): the file on disk (left) against what Edit would open
 * with (right), side by side, rendered or source (`pages.draftDiff`), with a note on how the two relate.
 */
export function PageDraftCompare({ path }: { readonly path: RepoPath }) {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const ignoreWhitespace = settings.diff.ignoreWhitespace;
  const q = useQuery(
    (signal) => services.pages.draftDiff(path, { ignoreWhitespace, signal }),
    [path, ignoreWhitespace],
    (i) => i.scope === 'page' && i.path === path,
  );
  const value = q.status === 'ready' ? q.value : null;
  return (
    <PageDiffCompare
      diff={value?.diff ?? null}
      status={q.status}
      {...(q.status === 'error' ? { error: q.error } : {})}
      onRetry={q.refresh}
      notice={value ? <DraftNotice view={value} /> : null}
    />
  );
}

/** How the draft relates to the file on disk now (the 3-way-aware hint of D-28). */
export function DraftNotice({ view }: { readonly view: PageDraftCompareView }) {
  const when = draftTimeLabel(view.savedAt);
  const text = (() => {
    switch (view.disk) {
      case 'unchanged':
        return `Draft ${when}. The file has not changed since. Restoring writes these changes into the file and opens the page in Edit.`;
      case 'merged':
        return `Draft ${when}. The file changed on disk after that, in other places: your changes apply cleanly to the new version, and the right side shows the result.`;
      case 'conflict':
        return `Draft ${when}. The file changed on disk after that, in the same places as your draft. The right side is your draft as it was; restoring it replaces the newer version on disk.`;
      case 'deleted':
        return `Draft ${when}. The file was deleted on disk after that. Restoring puts the page back with your draft.`;
    }
  })();
  return (
    <div data-testid="recovery-notice" data-disk={view.disk}>
      <InfoNote icon={view.disk === 'unchanged' ? 'history' : 'alert-triangle'}>{text}</InfoNote>
    </div>
  );
}
