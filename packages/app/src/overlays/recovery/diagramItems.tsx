import { lazy } from 'react';
import { mapObservable } from '@gitedit/platform';
import type { AppServices, DiagramDraftView, RepoPath } from '../../services/types';
import { diagramDraftPath } from '../../services/diagramDrafts';
import { createDiagramFile, openDiagramEditor, restoreNewDiagram } from '../diagramStore';
import { recoveryKey, registerRecoverySource, type RecoveryItem, type RecoverySource } from './items';

/** The pictures load with the dialog, not with the app. */
const DiagramDraftCompare = lazy(() => import('./DiagramDraftCompare').then((m) => ({ default: m.DiagramDraftCompare })));

/**
 * Diagram drafts in the recovery dialog (NFR-05, D-28, D-36): `diagrams.drafts`, the drafts earlier versions kept, next
 * to the page drafts. The comparison ({@link DiagramDraftCompare}) shows the disk version and the draft as pictures side
 * by side. "Restore" opens the diagram editor with the draft (`draft`: its id), which writes it into the file at once
 * and then drops it: on the file (`edit`; a deleted file is written back), on the tree's new file (`new-file`, created
 * by that write), or, for a slash-menu diagram, on the page in Edit, whose editor inserts the diagram once the write
 * stored it. "Discard" deletes the draft. The key is `diagram:<draft id>` ({@link recoveryKey}).
 */
export const diagramRecoverySource: RecoverySource = {
  kind: 'diagram',
  items: (services) => mapObservable(services.diagrams.drafts, (list) => list.map((d) => diagramItem(services, d))),
  pending: async (services) => (await services.diagrams.listDrafts()).length,
};

registerRecoverySource(diagramRecoverySource);

export function diagramItem(services: AppServices, d: DiagramDraftView): RecoveryItem {
  const key = recoveryKey('diagram', d.id);
  const t = d.target;
  const path = diagramDraftPath(t);
  return {
    kind: 'diagram',
    key,
    path,
    title: t.kind === 'new' ? 'New diagram' : path.slice(path.lastIndexOf('/') + 1),
    description: t.kind === 'new' ? `On ${docsRelative(services, path)}` : docsRelative(services, path),
    savedAt: d.savedAt,
    icon: 'shapes',
    noun: 'diagram',
    renderCompare: () => <DiagramDraftCompare key={key} draft={d} />,
    async restore() {
      if (t.kind === 'file') openDiagramEditor(t.path, { draft: d.id });
      else if (t.kind === 'new-file') createDiagramFile(t.path, d.format, { draft: d.id });
      else restoreNewDiagram(t.page, d.format, t.token, d.id);
    },
    discard: () => services.diagrams.discardDraft(d.id),
  };
}

function docsRelative(services: AppServices, path: RepoPath): string {
  const root = services.repositories.current.get()?.docsRoot ?? '';
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}
