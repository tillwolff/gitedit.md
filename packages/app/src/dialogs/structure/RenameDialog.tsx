import { useState } from 'react';
import { validateFileName } from '@gitedit/platform';
import { Button, Checkbox, DialogBody, DialogFooter, DialogHeader, Modal, TextField } from '@gitedit/ui';
import { useServices } from '../../services/context';
import type { EditRequest } from '../../services/types';
import { describeError } from '../../services/errors';
import { fileNameForTitle } from '../../tree/model';
import { continueWithPlan } from './flow';
import type { StructureTarget } from './store';

/**
 * Rename… (PageMenu, F2 outside the tree; FR-TREE-06, FR-TREE-09, Q-14): pages change their title; the file (for a
 * folder page: the folder) is renamed only when "Also rename the file" is ticked, and then every link to it is
 * rewritten (the preview lists them). Plain folders only have a name. The docs-root page keeps its README.md.
 */
export function RenameDialog({ target, onClose }: { readonly target: StructureTarget; readonly onClose: () => void }) {
  const services = useServices();
  const isFolder = target.kind === 'folder';
  const isHome = target.kind === 'home';
  const [title, setTitle] = useState(target.title);
  const [renameFile, setRenameFile] = useState(isFolder);
  const [name, setName] = useState(target.name);
  const [nameTouched, setNameTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileWord = target.kind === 'folderpage' || isFolder ? 'folder' : 'file';
  const suggested = target.kind === 'page' ? fileNameForTitle(title) : fileNameForTitle(title).replace(/\.md$/, '');
  const effectiveName = nameTouched ? name : renameFile && !isFolder ? suggested : name;
  const problems = renameFile ? validateFileName(effectiveName) : [];

  const submit = async () => {
    if (busy) return;
    const t = title.trim();
    const n = effectiveName.trim();
    let request: EditRequest | null = null;
    if (isFolder) {
      if (n && n !== target.name) request = { kind: 'rename', target: target.path, newFileName: n, renameFile: true };
    } else if (target.pagePath) {
      const titleChanged = t !== '' && t !== target.title;
      const fileName = target.kind === 'page' && n && !/\.(md|markdown)$/i.test(n) ? `${n}.md` : n;
      const fileChanged = renameFile && !isHome && fileName !== '' && fileName !== target.name;
      if (titleChanged || fileChanged)
        request = {
          kind: 'rename',
          target: target.pagePath,
          ...(titleChanged ? { newTitle: t } : {}),
          ...(fileChanged ? { newFileName: fileName, renameFile: true } : {}),
        };
    }
    if (!request) return onClose();
    if (problems.length) return setError(`This ${fileWord} name is not valid on every system.`);
    setBusy(true);
    setError(null);
    try {
      const plan = await services.workspace.plan(request);
      onClose();
      await continueWithPlan(services, plan, { affects: [target.path, ...(target.pagePath ? [target.pagePath] : [])] });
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
        <DialogHeader title={isFolder ? `Rename ${target.title}` : `Rename “${target.title}”`} />
        <DialogBody>
          {isFolder ? null : (
            <TextField
              label="Title"
              value={title}
              onChange={setTitle}
              autoFocus
              description="Changes the page title (front matter title or first heading). Links keep working."
            />
          )}
          {isHome ? null : (
            <>
              {isFolder ? null : (
                <Checkbox isSelected={renameFile} onChange={setRenameFile}>
                  Also rename the {fileWord}
                </Checkbox>
              )}
              <TextField
                label={isFolder ? 'Folder name' : target.kind === 'folderpage' ? 'Folder name' : 'File name'}
                mono
                autoFocus={isFolder}
                isDisabled={!renameFile}
                value={effectiveName}
                onChange={(v) => {
                  setName(v);
                  setNameTouched(true);
                  setError(null);
                }}
                isInvalid={error !== null || problems.length > 0}
                errorMessage={error ?? (problems.length ? `This ${fileWord} name is not valid on every system.` : undefined)}
                description={renameFile ? 'Links to it are updated everywhere.' : undefined}
              />
            </>
          )}
          {isHome && error ? <p className="ge-structure__error">{error}</p> : null}
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            Cancel
          </Button>
          <Button size={36} variant="primary" type="submit" isDisabled={busy}>
            Rename
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
