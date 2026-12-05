import { useState } from 'react';
import { Button, DialogBody, DialogFooter, DialogHeader, Modal } from '@gitedit/ui';
import { useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { continueWithPlan } from './flow';
import type { StructureTarget } from './store';

/**
 * FR-TREE-08: when the last child of a folder page is removed, offer to turn `foo/README.md` back into `foo.md`
 * (also reachable from the menus as "Convert to page"). Links to the page are rewritten by the plan.
 */
export function ToLeafDialog({ target, offered, onClose }: { readonly target: StructureTarget; readonly offered: boolean; readonly onClose: () => void }) {
  const services = useServices();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const folder = target.name;
  const readme = target.pagePath ? target.pagePath.slice(target.pagePath.lastIndexOf('/') + 1) : 'README.md';
  const convert = async () => {
    if (!target.pagePath || busy) return;
    setBusy(true);
    try {
      const plan = await services.workspace.plan({ kind: 'toLeafPage', folderPage: target.pagePath });
      onClose();
      await continueWithPlan(services, plan, { affects: [target.path, target.pagePath] });
    } catch (e) {
      setBusy(false);
      setError(describeError(e).message);
    }
  };
  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : onClose())} width={460}>
      <DialogHeader title={offered ? `${target.title} has no child pages left` : `Convert “${target.title}” to a page`} />
      <DialogBody>
        <p className="ge-structure__lead">
          Turn it back into a single page? <span className="ge-mono">{`${folder}/${readme}`}</span> becomes <span className="ge-mono">{`${folder}.md`}</span>{' '}
          and links to it are updated.
        </p>
        {error ? <p className="ge-structure__error">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button size={36} onPress={onClose}>
          {offered ? 'Keep folder page' : 'Cancel'}
        </Button>
        <Button size={36} variant="primary" autoFocus isDisabled={busy} onPress={() => void convert()}>
          Convert to page
        </Button>
      </DialogFooter>
    </Modal>
  );
}
