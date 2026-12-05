import { useEffect, useState } from 'react';
import { Button, DialogBody, DialogFooter, DialogHeader, Modal, Spinner } from '@gitedit/ui';
import { useServices } from '../../services/context';
import type { EditPlanView } from '../../services/types';
import { describeError } from '../../services/errors';
import { deleteFlowOptions } from './actions';
import { applyPlan } from './flow';
import { FileChangeList, PlanSummary, PlanWarnings } from './FileChanges';
import type { StructureTarget } from './store';

/**
 * Delete… (FR-TREE-06, NFR-05): always confirmed. The plan is made when the dialog opens so it can list every file
 * that goes (the page, its children and page-local assets) and warn about links that will break. Undo is offered in
 * the toast afterwards; on desktop the files go to the OS trash.
 */
export function DeleteDialog({ target, onClose }: { readonly target: StructureTarget; readonly onClose: () => void }) {
  const services = useServices();
  const [plan, setPlan] = useState<EditPlanView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const docsRoot = services.workspace.tree.get()?.docsRoot ?? '';
  const targetPath = target.kind === 'page' ? (target.pagePath ?? target.path) : target.path;

  useEffect(() => {
    let alive = true;
    services.workspace.plan({ kind: 'delete', targets: [targetPath] }).then(
      (p) => {
        if (alive) setPlan(p);
        else void services.workspace.discardPlan(p.id).catch(() => {});
      },
      (e: unknown) => alive && setError(describeError(e).message),
    );
    return () => {
      alive = false;
    };
  }, [services, targetPath]);

  const cancel = () => {
    if (plan) void services.workspace.discardPlan(plan.id).catch(() => {});
    onClose();
  };
  const confirm = async () => {
    if (!plan || busy) return;
    setBusy(true);
    const tree = services.workspace.tree.get();
    onClose();
    await applyPlan(services, plan, deleteFlowOptions(tree, target));
  };
  const what = target.kind === 'folder' ? 'folder' : 'page';
  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : cancel())} width={500} role="alertdialog">
      <DialogHeader title={`Delete “${target.title}”?`} />
      <DialogBody>
        <p className="ge-structure__lead">
          {target.kind === 'folder' || target.kind === 'folderpage'
            ? `The ${what}, its pages and their images are removed from the working tree.`
            : 'The page and its images are removed from the working tree.'}{' '}
          You can undo this right away; committed versions stay in the history.
        </p>
        {plan ? (
          <div className="ge-structure__section">
            <PlanSummary plan={plan} />
            <FileChangeList files={plan.files} docsRoot={docsRoot} />
          </div>
        ) : error ? null : (
          <Spinner label="Checking what will be deleted" />
        )}
        {plan ? <PlanWarnings warnings={plan.warnings} /> : null}
        {error ? <p className="ge-structure__error">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button size={36} onPress={cancel} autoFocus>
          Cancel
        </Button>
        <Button size={36} variant="danger" isDisabled={!plan || busy} onPress={() => void confirm()}>
          {what === 'folder' ? 'Delete folder' : 'Delete page'}
        </Button>
      </DialogFooter>
    </Modal>
  );
}
