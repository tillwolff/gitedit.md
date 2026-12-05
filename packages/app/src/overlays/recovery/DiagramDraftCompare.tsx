import { InfoNote } from '@gitedit/ui';
import { useQuery, useServices } from '../../services/context';
import { draftTimeLabel } from '../../services/format';
import type { DiagramDraftView } from '../../services/types';
import { DiagramComparePanes, diskPicture, pictureError, xmlPicture, type DiagramPictureState } from '../../components/compare/DiagramCompare';

/** How a diagram draft relates to the disk now (D-28). */
export type DiagramDraftDisk = 'unchanged' | 'changed' | 'deleted' | 'new';

/**
 * The selected diagram draft (kept by an earlier version) in "Recover unsaved changes" (NFR-05, D-28, D-36):
 * before/after pictures side by side. Left the file on disk now (its image, i.e. the export page; the first page
 * rendered for a plain `.drawio`; "New diagram" or "Deleted on disk" placeholders), right the draft's first page
 * rendered by the hidden draw.io instance (`diagrams.renderSvg`), with a note on how the two relate and what Restore
 * writes.
 */
export function DiagramDraftCompare({ draft }: { readonly draft: DiagramDraftView }) {
  const services = useServices();
  const t = draft.target;
  const path = t.kind === 'new' ? null : t.path;
  const disk = useQuery(async (signal) => (path === null ? null : diskPicture(services, path, signal)), [services, path, draft.savedAt]);
  const mine = useQuery(
    async (signal) => {
      const d = await services.diagrams.draft(draft.id);
      if (!d) throw new Error('This draft is no longer kept.');
      return xmlPicture(services, d.xml, signal);
    },
    [services, draft.id, draft.savedAt],
  );
  const relation: DiagramDraftDisk | null =
    t.kind !== 'file' && (disk.status !== 'ready' || disk.value === null)
      ? 'new'
      : disk.status !== 'ready'
        ? null
        : disk.value === null
          ? 'deleted'
          : disk.value.oid === draft.baseOid
            ? 'unchanged'
            : 'changed';
  const left: DiagramPictureState =
    disk.status === 'loading'
      ? { status: 'loading' }
      : disk.status === 'error'
        ? { status: 'error', message: pictureError(disk.error) }
        : disk.value === null
          ? { status: 'none', text: t.kind === 'file' ? 'Deleted on disk.' : 'New diagram: there is no file yet.' }
          : { status: 'ready', url: disk.value.url };
  const right: DiagramPictureState =
    mine.status === 'loading'
      ? { status: 'loading' }
      : mine.status === 'error'
        ? { status: 'error', message: pictureError(mine.error) }
        : { status: 'ready', url: mine.value };
  const shows =
    disk.status === 'ready' && disk.value?.shows === 'image' ? 'The left side is the file’s image (its export page)' : 'The left side shows the first page';
  return (
    <DiagramComparePanes
      left={{
        label: 'On disk',
        detail: relation === 'new' ? 'not created yet' : relation === 'deleted' ? 'deleted' : relation === 'changed' ? 'changed since the draft' : 'now',
        picture: left,
        testId: 'recovery-disk-image',
      }}
      right={{ label: 'Your draft', detail: draftTimeLabel(draft.savedAt), picture: right, testId: 'recovery-draft-image' }}
      notice={
        relation ? (
          <DiagramDraftNotice relation={relation} savedAt={draft.savedAt} shows={relation === 'unchanged' || relation === 'changed' ? shows : null} />
        ) : null
      }
    />
  );
}

function DiagramDraftNotice({ relation, savedAt, shows }: { readonly relation: DiagramDraftDisk; readonly savedAt: string; readonly shows: string | null }) {
  const when = draftTimeLabel(savedAt);
  const text = (() => {
    switch (relation) {
      case 'unchanged':
        return `Draft ${when}. The file has not changed since. Restoring writes the draft into the file and opens it in the diagram editor.`;
      case 'changed':
        return `Draft ${when}. The file changed on disk after that. Restoring writes your draft over the newer version on disk and opens it in the diagram editor.`;
      case 'deleted':
        return `Draft ${when}. The file was deleted on disk after that. Restoring puts the file back with your draft and opens it in the diagram editor.`;
      case 'new':
        return `Draft ${when} of a new diagram that was never created. Restoring creates the file and opens it in the diagram editor.`;
    }
  })();
  return (
    <div data-testid="recovery-notice" data-disk={relation}>
      <InfoNote icon={relation === 'unchanged' || relation === 'new' ? 'history' : 'alert-triangle'}>
        {text} {shows ? `${shows}; the right side shows the draft’s first page.` : 'The right side shows the draft’s first page.'}
      </InfoNote>
    </div>
  );
}
