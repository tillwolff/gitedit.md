import { useEffect, useState } from 'react';
import { isDiagramFileName } from '@gitedit/workspace';
import { Button, Checkbox, DialogBody, DialogFooter, DialogHeader, EmptyState, Icon, IconButton, Modal, Spinner, type IconName } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { RepoPath, UnusedFile, UnusedFilesView } from '../services/types';
import { describeError } from '../services/errors';
import { plural, sizeLabel } from '../services/format';
import { navigate, setOverlay } from '../router';
import { applyPlan } from '../dialogs/structure/flow';
import './UnusedFiles.css';

/**
 * "Unused files" (FR-ASSET-09): the images, diagrams and other files of the docs root (or of `folder`) that no page
 * links to or shows, with bulk delete. Not on a board: built from the dialog, list and checkbox styles of the structural
 * dialogs. Opened from the repository menu, the tree's context menu of a folder (that folder only) and the command
 * `app.findUnusedFiles` (overlay `unused-files`, `o.folder`).
 *
 * Every file starts selected: the report exists to clean up. Unticked files stay unticked while the report updates
 * (the tree changed, a page now links to a file, a file was added). "Delete N files" deletes them as one change through
 * the workspace (`plan({ kind: 'delete' })`), so the toast offers Undo and on desktop the files go to the trash. Only
 * links in pages count, so a file another tool uses (a site's logo in its config) shows too: the note says so.
 */
export function UnusedFiles({ folder, onClose }: { readonly folder: RepoPath | null; readonly onClose: () => void }) {
  const services = useServices();
  const tree = useObservable(services.workspace.tree);
  const [view, setView] = useState<UnusedFilesView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Files the user unticked (new files start ticked). */
  const [unticked, setUnticked] = useState<ReadonlySet<RepoPath>>(new Set());
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const treeVersion = tree?.version ?? null;

  // Again whenever the tree changes (a file added or deleted, pages saved elsewhere): what is unused may have changed.
  useEffect(() => {
    if (treeVersion === null) return;
    let alive = true;
    services.workspace.unusedFiles(folder).then(
      (v) => {
        if (!alive) return;
        setView(v);
        setLoadError(null);
      },
      (e: unknown) => alive && setLoadError(describeError(e).message),
    );
    return () => {
      alive = false;
    };
  }, [services, folder, treeVersion, attempt]);

  const files = view?.files ?? [];
  const selected = files.filter((f) => !unticked.has(f.path));
  const selectedBytes = selected.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0);
  const where = view?.displayFolder ?? '';

  const toggle = (path: RepoPath, on: boolean) =>
    setUnticked((prev) => {
      const next = new Set(prev);
      if (on) next.delete(path);
      else next.add(path);
      return next;
    });
  const toggleAll = (on: boolean) => setUnticked(on ? new Set() : new Set(files.map((f) => f.path)));

  const open = (f: UnusedFile) => {
    onClose();
    navigate(isDiagramFileName(f.name) ? { screen: 'diagram', path: f.path } : { screen: 'file', path: f.path });
  };

  const remove = async () => {
    if (busy || selected.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const plan = await services.workspace.plan({ kind: 'delete', targets: selected.map((f) => f.path) });
      onClose();
      // The toast says what went and offers Undo (StructureHost).
      await applyPlan(services, plan, { affects: selected.map((f) => f.path) });
    } catch (e) {
      setBusy(false);
      setError(describeError(e).message);
    }
  };

  const body = (() => {
    if (loadError !== null && view === null) return <p className="ge-unused__error">{loadError}</p>;
    if (view === null) return <Spinner label="Looking for files no page uses" />;
    if (!view.complete)
      return (
        <EmptyState
          action={
            <Button size={32} onPress={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
          }
        >
          Still reading the pages. Try again in a moment.
        </EmptyState>
      );
    if (files.length === 0)
      return (
        <p className="ge-unused__empty">
          <Icon name="check-circle" size={16} strokeWidth={2} />
          <span>
            Every file in <span className="ge-mono">{where}</span> is used by a page.
          </span>
        </p>
      );
    return (
      <>
        <div className="ge-unused__section">
          <div className="ge-unused__all">
            <Checkbox
              isSelected={selected.length === files.length}
              isIndeterminate={selected.length > 0 && selected.length < files.length}
              onChange={toggleAll}
              aria-label="Select all files"
            >
              {`${plural(files.length, 'file')} · ${sizeLabel(view.totalBytes)}`}
            </Checkbox>
          </div>
          <ul className="ge-unused__list" aria-label="Unused files">
            {files.map((f) => (
              <li key={f.path} className="ge-unused__row">
                {/* The whole row but the open button ticks and unticks the file. */}
                <Checkbox
                  className="ge-unused__check"
                  isSelected={!unticked.has(f.path)}
                  onChange={(on) => toggle(f.path, on)}
                  aria-label={`${f.folder}${f.name}`}
                >
                  <Icon name={iconFor(f.name)} size={16} strokeWidth={1.8} className="ge-unused__icon" />
                  <span className="ge-unused__name">
                    <span className="ge-unused__file">{f.name}</span>
                    {f.folder ? <span className="ge-unused__folder">{f.folder}</span> : null}
                  </span>
                  {f.sizeBytes !== null ? <span className="ge-unused__size">{sizeLabel(f.sizeBytes)}</span> : null}
                </Checkbox>
                <IconButton icon="eye" size={28} iconSize={15} label={`Open ${f.name}`} hint="Press to open this file" onPress={() => open(f)} />
              </li>
            ))}
          </ul>
        </div>
        <p className="ge-unused__note">
          <Icon name="info" size={14} strokeWidth={2} />
          <span>Only links in pages count. Before you delete a file, check that nothing else uses it, such as your site&apos;s logo.</span>
        </p>
      </>
    );
  })();

  return (
    <Modal isOpen onOpenChange={(isOpen) => (isOpen ? undefined : onClose())} width={600}>
      <DialogHeader title="Unused files" />
      <DialogBody>
        <p className="ge-unused__lead">
          Images, diagrams and other files in <span className="ge-mono">{where || '…'}</span> that no page links to or shows.
        </p>
        {body}
        {error !== null ? <p className="ge-unused__error">{error}</p> : null}
      </DialogBody>
      <DialogFooter
        start={
          selected.length > 0 && selected.length < files.length ? (
            <span className="ge-unused__footer-note">{`${plural(selected.length, 'file')} selected · ${sizeLabel(selectedBytes)}`}</span>
          ) : selected.length > 0 ? (
            <span className="ge-unused__footer-note">You can undo this right away.</span>
          ) : undefined
        }
      >
        <Button size={36} onPress={onClose} autoFocus>
          Cancel
        </Button>
        <Button size={36} variant="danger" isDisabled={selected.length === 0 || busy} onPress={() => void remove()}>
          {selected.length === 0 ? 'Delete' : `Delete ${plural(selected.length, 'file')}`}
        </Button>
      </DialogFooter>
    </Modal>
  );
}

function iconFor(name: string): IconName {
  if (isDiagramFileName(name)) return 'shapes';
  return /\.(png|jpe?g|gif|svg|webp|avif|bmp|ico|tiff?)$/i.test(name) ? 'image' : 'file';
}
