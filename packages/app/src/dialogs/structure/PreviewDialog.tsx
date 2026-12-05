import { useState } from 'react';
import { Button, DialogBody, DialogFooter, DialogHeader, InfoNote, Modal } from '@gitedit/ui';
import { useServices } from '../../services/context';
import type { EditPlanView } from '../../services/types';
import { applyPlan } from './flow';
import { FileChangeList, PlanSummary, PlanWarnings } from './FileChanges';
import type { EditFlowOptions } from './store';

const CONFIRM: Partial<Record<EditPlanView['request']['kind'], string>> = {
  move: 'Move',
  rename: 'Rename',
  delete: 'Delete',
  createChildPage: 'Create page',
  createPage: 'Create page',
  duplicate: 'Duplicate',
  reorder: 'Change order',
  setOrderMode: 'Change order',
  toLeafPage: 'Convert to page',
  toFolderPage: 'Convert to folder page',
  createFolderReadme: 'Create README',
};

/**
 * WorkspaceEdit preview (IMPLEMENTATION 3.8/4): "What will change" with every file, rewritten links and warnings.
 * Apply runs the plan (toast with Undo follows); Cancel discards it.
 */
export function PreviewDialog({ plan, flow, onClose }: { readonly plan: EditPlanView; readonly flow: EditFlowOptions; readonly onClose: () => void }) {
  const services = useServices();
  const [busy, setBusy] = useState(false);
  const docsRoot = services.workspace.tree.get()?.docsRoot ?? '';
  const cancel = () => {
    void services.workspace.discardPlan(plan.id).catch(() => {});
    onClose();
  };
  const apply = async () => {
    setBusy(true);
    await applyPlan(services, plan, flow);
    onClose();
  };
  const destructive = flow.destructive ?? plan.request.kind === 'delete';
  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : cancel())} width={520}>
      <DialogHeader title={plan.label} />
      <DialogBody>
        {flow.note ? <InfoNote>{flow.note}</InfoNote> : null}
        <div className="ge-structure__section">
          <h3 className="ge-structure__heading">What will change</h3>
          <PlanSummary plan={plan} />
          <FileChangeList files={plan.files} docsRoot={docsRoot} />
        </div>
        <PlanWarnings warnings={plan.warnings} />
      </DialogBody>
      <DialogFooter>
        <Button size={36} onPress={cancel} isDisabled={busy}>
          Cancel
        </Button>
        <Button size={36} variant={destructive ? 'danger' : 'primary'} autoFocus onPress={() => void apply()} isDisabled={busy}>
          {flow.confirmLabel ?? CONFIRM[plan.request.kind] ?? 'Apply'}
        </Button>
      </DialogFooter>
    </Modal>
  );
}
