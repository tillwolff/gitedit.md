import { useState } from 'react';
import { applyResolutions, type Resolution } from '@gitedit/diff';
import { Button, DialogFooter, DialogHeader, Icon, Modal } from '@gitedit/ui';
import { useServices } from '../../services/context';
import type { ConflictedPageView, DiskConflictView, PageEditSession } from '../../services/types';
import { useCommand } from '../../shell/CommandLayer';
import { ConflictView, type MergeView } from '../merge/ConflictView';
import { diskWords, pickRegion, stepConflict } from '../merge/model';
import '../merge/merge.css';
import './diskConflict.css';

type Resolutions = Readonly<Record<string, Resolution | null>>;
/** Every tick, Done and Reset is one step (as on the Merge screen); immutable, so React sees every change. */
interface History {
  readonly past: readonly Resolutions[];
  readonly present: Resolutions;
  readonly future: readonly Resolutions[];
}

/**
 * The Two versions window (FR-REPO-09, D-37; design board ExternalChange, state `overlap`): the page's edits not
 * written yet and a change made outside GitEdit.md changed the same words. Everything else of both versions is
 * combined already; here the user chooses, place by place, what to keep ("Use yours", "Use disk version", both, or
 * their own text), with the Merge screen's panes (`ConflictView`) in this window's words (`diskWords`): it is about
 * two versions of one file, so it names no branch and commits nothing. "Save result" hands the choices to the session
 * (`resolveConflict`), which applies them as one undoable change and writes the file.
 *
 * Modal and not dismissable: nothing is written until the user chose, and focus goes to the window, not to a choice,
 * so keys typed on when it opens change nothing. A change on disk while the window is open is noted in the footer and
 * combined in after the choice; when it touches the same words again, the session asks once more (`round` 2: a
 * follow-up window whose sides are the version the user chose and the newer file).
 */
export function DiskConflictDialog({
  session,
  conflict,
  title,
  displayPath,
}: {
  readonly session: PageEditSession;
  readonly conflict: DiskConflictView;
  readonly title: string;
  readonly displayPath: string;
}) {
  const services = useServices();
  const os = services.app.info.os;
  const doc = conflict.doc;
  const words = diskWords(conflict.round);
  const [history, setHistory] = useState<History>({ past: [], present: {}, future: [] });
  const [regionId, setRegionId] = useState<string | null>(null);
  const [view, setView] = useState<MergeView>('rendered');
  const [editing, setEditing] = useState<{ readonly regionId: string; readonly draft: string } | null>(null);

  const resolutions = history.present;
  const result = applyResolutions(doc, resolutions);
  const page: ConflictedPageView = {
    path: doc.path,
    displayPath,
    title,
    mineLabel: doc.mineLabel,
    theirsLabel: doc.theirsLabel,
    regions: doc.regions.map((r) => ({ ...r, resolution: resolutions[r.id] ?? null })),
    resultText: result.text,
    resultOrigins: result.origins,
    resultRanges: result.ranges,
    segments: doc.segments,
  };
  const region = pickRegion(page, { regionId, land: 'auto' });
  const left = page.regions.filter((r) => !r.resolution).length;

  const resolve = (r: Resolution | null) => {
    if (!region) return;
    setRegionId(region.id);
    setEditing(null);
    setHistory((h) => ({ past: [...h.past, h.present], present: { ...h.present, [region.id]: r }, future: [] }));
  };
  const undo = () => {
    setEditing(null);
    setHistory((h) => (h.past.length ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1]!, future: [h.present, ...h.future] } : h));
  };
  const redo = () => {
    setEditing(null);
    setHistory((h) => (h.future.length ? { past: [...h.past, h.present], present: h.future[0]!, future: h.future.slice(1) } : h));
  };
  useCommand({ id: 'disk-conflict.undo', title: 'Undo choice', keys: ['Mod+Z'], inEditable: false, enabled: () => history.past.length > 0, run: undo });
  useCommand({ id: 'disk-conflict.redo', title: 'Redo choice', keys: ['Mod+Shift+Z'], inEditable: false, enabled: () => history.future.length > 0, run: redo });

  const step = (delta: -1 | 1) => {
    if (!region) return;
    const next = stepConflict([page], page, region.id, delta);
    if (next?.regionId) {
      setEditing(null);
      setRegionId(next.regionId);
    }
  };

  const again = conflict.round > 1;
  return (
    <Modal isOpen isDismissable={false} isKeyboardDismissDisabled width="min(1240px, 100%)" top={40} className="ge-dc">
      <DialogHeader title={again ? 'This page changed on disk again' : 'This page changed on disk while you were typing'} hideClose />
      <p className="ge-dc__intro">
        {again ? (
          <>
            While you chose, another program changed <code>{displayPath}</code> again, at the same place as the version you chose. Choose once more which text
            to keep there.
          </>
        ) : (
          <>
            Another program changed <code>{displayPath}</code> at the same place as your last edits. Choose which text to keep there; everything else from both
            versions is already combined.
          </>
        )}{' '}
        This only decides what the file holds: no branch or commit is involved.
      </p>
      <div className="ge-dc__body">
        {region ? (
          <ConflictView
            page={page}
            region={region}
            view={view}
            onView={setView}
            canPrev={stepConflict([page], page, region.id, -1) !== null}
            canNext={stepConflict([page], page, region.id, 1) !== null}
            onStep={step}
            onResolve={resolve}
            canUndo={history.past.length > 0}
            canRedo={history.future.length > 0}
            onUndo={undo}
            onRedo={redo}
            editing={editing?.regionId === region.id ? { draft: editing.draft } : null}
            onEditing={(e) => {
              setRegionId(region.id);
              setEditing(e ? { regionId: region.id, draft: e.draft } : null);
            }}
            os={os}
            words={words}
          />
        ) : null}
      </div>
      <DialogFooter
        start={
          conflict.changedAgain ? (
            <span className="ge-dc__note" role="status">
              <Icon name="alert-circle" size={15} strokeWidth={1.9} className="ge-dc__note-icon" />
              The file changed on disk again meanwhile. That change is combined in when you save; if it touches the same text, you choose once more.
            </span>
          ) : (
            <span className="ge-dc__note">Saving writes the result to the file. Undo in the page brings your own version back.</span>
          )
        }
      >
        {left > 0 ? (
          <span className="ge-dc__left">
            Decide {left} more {left === 1 ? words.one : words.many} to save.
          </span>
        ) : null}
        <Button
          variant="primary"
          size={36}
          isDisabled={left > 0}
          hint="Press to write the result to the file"
          onPress={() => session.resolveConflict(resolutions)}
        >
          Save result
        </Button>
      </DialogFooter>
    </Modal>
  );
}
