import { useState } from 'react';
import { validateFileName } from '@gitedit/platform';
import { diagramFormatOf } from '@gitedit/drawio';
import { Button, DialogBody, DialogFooter, DialogHeader, Modal, TextField } from '@gitedit/ui';
import { useServices } from '../../services/context';
import { docsRelative } from '../../tree/model';
import { diagramFileName, isPathTaken, suggestDiagramStem } from '../../diagrams/naming';
import { createDiagramFile } from '../../overlays/diagramStore';

/**
 * "New diagram" from the page tree or the folder menu (FR-DIO-03; not designed, follows the New page dialog). Asks
 * for the file name (default `diagram`, or the next free `diagram-2`, …; the extension is the configured default
 * format unless the name carries its own), then opens the diagram editor on an empty diagram. Like a new diagram
 * from the slash menu, nothing is written until the first change, whose write creates the file (D-27, D-36); a name
 * that is already taken is refused here and, if it got taken meanwhile, by that write (never an overwrite).
 */
export function NewDiagramDialog({ folder, folderLabel, onClose }: { readonly folder: string; readonly folderLabel: string; readonly onClose: () => void }) {
  const services = useServices();
  const tree = services.workspace.tree.get();
  const docsRoot = tree?.docsRoot ?? '';
  const format = services.diagrams.defaultFormat();
  const [name, setName] = useState(() => suggestDiagramStem(tree, folder, format));
  const fileName = diagramFileName(name, format);
  const path = folder ? `${folder}/${fileName}` : fileName;
  const problem = !name.trim()
    ? null
    : validateFileName(fileName).filter((p) => p !== 'not-nfc').length
      ? 'This file name is not valid on every system.'
      : isPathTaken(tree, path)
        ? `${fileName} already exists in ${folderLabel}.`
        : null;

  const submit = () => {
    if (!name.trim() || problem) return;
    onClose();
    createDiagramFile(path, diagramFormatOf(fileName) ?? format);
  };

  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : onClose())} width={480}>
      <form
        data-testid="new-diagram-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogHeader title={`New diagram in ${folderLabel}`} />
        <DialogBody>
          <TextField
            label="File name"
            mono
            value={name}
            onChange={setName}
            autoFocus
            isInvalid={problem !== null}
            errorMessage={problem ?? undefined}
            description={
              <>
                Creates <span className="ge-mono">{docsRelative(path, docsRoot)}</span> with your first change
              </>
            }
          />
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            Cancel
          </Button>
          <Button
            size={36}
            variant="primary"
            type="submit"
            isDisabled={!name.trim() || problem !== null}
            hint="Press to open the diagram editor on a new diagram"
          >
            Create diagram
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
