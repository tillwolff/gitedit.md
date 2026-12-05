import { useState } from 'react';
import type { DiagramFormat } from '@gitedit/drawio';
import { basename, dirname, validateFileName } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, Modal, TextField } from '@gitedit/ui';
import { useServices } from '../services/context';
import type { EditPlanView, RepoPath } from '../services/types';
import { describeError } from '../services/errors';
import { docsRelative } from '../tree/model';
import { diagramStem, isPathTaken, renamedDiagramFileName } from '../diagrams/naming';
import { FileChangeList, PlanSummary, PlanWarnings } from '../dialogs/structure/FileChanges';
import '../dialogs/structure/structure.css';

/**
 * "Rename…" in the diagram editor's header (FR-DIO-01, FR-TREE-06; not designed, follows the Rename and New diagram
 * dialogs): the name field holds the stem and the file keeps its format (`.drawio.svg`, …). The rename is the
 * workspace's `rename` edit, so every link to the file follows; when it changes more than the file (links in pages),
 * the dialog lists what will change first, as the structural preview does. `plan` writes what the editor has not
 * written yet before it plans, `apply` moves the open editor to the new file.
 */
export function DiagramRenameDialog({
  path,
  format,
  plan,
  apply,
  onClose,
}: {
  readonly path: RepoPath;
  readonly format: DiagramFormat;
  readonly plan: (fileName: string) => Promise<EditPlanView>;
  readonly apply: (plan: EditPlanView) => Promise<void>;
  readonly onClose: () => void;
}) {
  const services = useServices();
  const tree = services.workspace.tree.get();
  const docsRoot = tree?.docsRoot ?? '';
  const folder = dirname(path);
  const [name, setName] = useState(() => diagramStem(basename(path)));
  const [preview, setPreview] = useState<EditPlanView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileName = renamedDiagramFileName(name, format);
  const next = fileName === null ? null : folder ? `${folder}/${fileName}` : fileName;
  const unchanged = next === path;
  const problem = !name.trim()
    ? null
    : fileName === null || next === null
      ? `A .${format} diagram keeps its ending.`
      : validateFileName(fileName).filter((p) => p !== 'not-nfc').length
        ? 'This file name is not valid on every system.'
        : // A case-only rename of the file itself is fine.
          !unchanged && next.toLowerCase() !== path.toLowerCase() && isPathTaken(tree, next)
          ? `${fileName} already exists in this folder.`
          : null;

  const run = async (planned: EditPlanView) => {
    await apply(planned);
    onClose();
  };

  const submit = async () => {
    if (busy || !name.trim() || problem !== null || fileName === null) return;
    if (unchanged) return onClose();
    setBusy(true);
    setError(null);
    try {
      const planned = await plan(fileName);
      if (planned.needsConfirmation) {
        setPreview(planned);
        setBusy(false);
      } else await run(planned);
    } catch (e) {
      setBusy(false);
      setError(describeError(e).message);
    }
  };

  const confirm = async () => {
    if (busy || !preview) return;
    setBusy(true);
    setError(null);
    try {
      await run(preview);
    } catch (e) {
      setBusy(false);
      setError(describeError(e).message);
    }
  };

  const cancel = () => {
    if (preview) void services.workspace.discardPlan(preview.id).catch(() => {});
    onClose();
  };

  return (
    <Modal isOpen onOpenChange={(open) => (open || busy ? undefined : cancel())} width={preview ? 520 : 480}>
      {preview ? (
        <div data-testid="diagram-rename-preview">
          <DialogHeader title={preview.label} />
          <DialogBody>
            <div className="ge-structure__section">
              <h3 className="ge-structure__heading">What will change</h3>
              <PlanSummary plan={preview} />
              <FileChangeList files={preview.files} docsRoot={docsRoot} />
            </div>
            <PlanWarnings warnings={preview.warnings} />
            {error ? (
              <p className="ge-structure__error" role="alert">
                {error}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button size={36} onPress={cancel} isDisabled={busy}>
              Cancel
            </Button>
            <Button size={36} variant="primary" autoFocus onPress={() => void confirm()} isDisabled={busy}>
              Rename
            </Button>
          </DialogFooter>
        </div>
      ) : (
        <form
          data-testid="diagram-rename-dialog"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogHeader title={`Rename ${basename(path)}`} />
          <DialogBody>
            <TextField
              label="File name"
              mono
              value={name}
              onChange={(v) => {
                setName(v);
                setError(null);
              }}
              autoFocus
              isInvalid={error !== null || problem !== null}
              errorMessage={error ?? problem ?? undefined}
              description={
                next !== null && !unchanged ? (
                  <>
                    Becomes <span className="ge-mono">{docsRelative(next, docsRoot)}</span>. Links to it are updated everywhere.
                  </>
                ) : (
                  'Links to it are updated everywhere.'
                )
              }
            />
          </DialogBody>
          <DialogFooter>
            <Button size={36} onPress={cancel} isDisabled={busy}>
              Cancel
            </Button>
            <Button
              size={36}
              variant="primary"
              type="submit"
              isDisabled={busy || !name.trim() || problem !== null}
              hint="Press to rename the diagram file and update the links to it"
            >
              Rename
            </Button>
          </DialogFooter>
        </form>
      )}
    </Modal>
  );
}
