import { lazy } from 'react';
import { mapObservable } from '@gitedit/platform';
import type { AppServices, PageDraftView, RepoPath } from '../../services/types';
import { navigate } from '../../router';
import { recoveryKey, registerRecoverySource, type RecoveryItem, type RecoverySource } from './items';

/** The comparison pulls in the diff views; it loads with the dialog, not with the app. */
const PageDraftCompare = lazy(() => import('./PageDraftCompare').then((m) => ({ default: m.PageDraftCompare })));

/**
 * Page drafts in the recovery dialog (NFR-05, D-28, D-36): `pages.drafts`, the drafts earlier versions kept. The
 * comparison ({@link PageDraftCompare}) is the file on disk against what Restore writes. "Restore" writes it into the
 * file (`pages.restoreDraft`: through the open editor as one undoable change when the page is open) and opens the
 * page in Edit.
 */
export const pageRecoverySource: RecoverySource = {
  kind: 'page',
  items: (services) => mapObservable(services.pages.drafts, (list) => list.map((d) => pageItem(services, d))),
  pending: async (services) => (await services.pages.listDrafts()).length,
};

registerRecoverySource(pageRecoverySource);

function pageItem(services: AppServices, d: PageDraftView): RecoveryItem {
  const key = recoveryKey('page', d.path);
  return {
    kind: 'page',
    key,
    path: d.path,
    title: d.title,
    description: docsRelative(services, d.path),
    savedAt: d.savedAt,
    icon: 'page',
    noun: 'page',
    renderCompare: () => <PageDraftCompare key={key} path={d.path} />,
    async restore() {
      await services.pages.restoreDraft(d.path);
      navigate({ screen: 'page', path: d.path, mode: 'edit' });
    },
    discard: () => services.pages.discardDraft(d.path),
  };
}

function docsRelative(services: AppServices, path: RepoPath): string {
  const root = services.repositories.current.get()?.docsRoot ?? '';
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}
