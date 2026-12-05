import { useState } from 'react';
import { validateFileName } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, InfoNote, Modal, TextField } from '@gitedit/ui';
import { useServices } from '../../services/context';
import type { EditRequest } from '../../services/types';
import { describeError } from '../../services/errors';
import { childConversion, docsRelative, fileNameForTitle } from '../../tree/model';
import { continueWithPlan } from './flow';
import type { StructureTarget } from './store';

/**
 * New page / new child page (FR-TREE-06, FR-TREE-07, FR-UX-02 templates later). The file name follows the title
 * until edited. A child of a leaf page explains the conversion `testing.md` → `testing/README.md`; that plan needs
 * confirmation, so the preview (files and links) follows before anything is written.
 */
export function NewPageDialog({
  folder,
  folderLabel,
  parent,
  openIn = 'edit',
  onClose,
}: {
  readonly folder: string;
  readonly folderLabel: string;
  readonly parent?: StructureTarget;
  readonly openIn?: 'read' | 'edit';
  readonly onClose: () => void;
}) {
  const services = useServices();
  const docsRoot = services.workspace.tree.get()?.docsRoot ?? '';
  const [title, setTitle] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effectiveName = fileName ?? fileNameForTitle(title);
  const parentNode = parent ? services.workspace.tree.get()?.nodes.get(parent.nodeId) : undefined;
  const conversion = parentNode ? childConversion(parentNode) : null;
  const nameProblem = fileName !== null ? validateFileName(effectiveName) : [];
  const heading = parent ? `New page inside ${parent.title}` : `New page in ${folderLabel}`;

  const submit = async () => {
    const t = title.trim();
    if (!t || busy) return;
    if (nameProblem.length) return setError('This file name is not valid on every system.');
    const name = /\.(md|markdown)$/i.test(effectiveName) ? effectiveName : `${effectiveName}.md`;
    const request: EditRequest =
      parent && parent.pagePath && parent.kind !== 'home' && parent.kind !== 'folder'
        ? { kind: 'createChildPage', parentPage: parent.pagePath, title: t, fileName: name }
        : { kind: 'createPage', folder, title: t, fileName: name };
    setBusy(true);
    setError(null);
    try {
      const plan = await services.workspace.plan(request);
      onClose();
      await continueWithPlan(services, plan, { navigate: 'result', openIn, ...(conversion ? { affects: [parent!.path] } : {}) });
    } catch (e) {
      setBusy(false);
      setError(describeError(e).message);
    }
  };

  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : onClose())} width={480}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <DialogHeader title={heading} />
        <DialogBody>
          <TextField label="Title" value={title} onChange={setTitle} autoFocus placeholder="Untitled" />
          <TextField
            label="File name"
            mono
            value={effectiveName}
            onChange={(v) => {
              setFileName(v);
              setError(null);
            }}
            isInvalid={error !== null || nameProblem.length > 0}
            errorMessage={error ?? (nameProblem.length ? 'This file name is not valid on every system.' : undefined)}
            description={
              <>
                Creates <span className="ge-mono">{docsRelative(`${folder}/${effectiveName}`, docsRoot)}</span>
              </>
            }
          />
          {conversion ? (
            <InfoNote>
              {parent!.title} becomes a folder page: <span className="ge-mono">{conversion.from}</span> moves to{' '}
              <span className="ge-mono">{conversion.to}</span> and links are updated.
            </InfoNote>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            Cancel
          </Button>
          <Button size={36} variant="primary" type="submit" isDisabled={!title.trim() || busy}>
            Create page
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
