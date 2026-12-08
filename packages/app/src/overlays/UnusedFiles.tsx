import { useEffect, useState } from 'react';
import { isDiagramFileName } from '@gitedit/workspace';
import { Button, Checkbox, DialogBody, DialogFooter, DialogHeader, EmptyState, Icon, IconButton, Modal, Spinner, type IconName } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { RepoPath, UnusedFile, UnusedFilesView } from '../services/types';
import { describeError } from '../services/errors';
import { plural, sizeLabel } from '../services/format';
import { navigate, setOverlay } from '../router';
import { applyPlan, continueWithPlan } from '../dialogs/structure/flow';
import './UnusedFiles.css';

/**
 * "Unused files" (FR-ASSET-09): the images, diagrams and other files of the docs root (or of `folder`) that no page
 * links to or shows, with bulk delete. Not on a board: built from the dialog, list and checkbox styles of the structural
 * dialogs. Opened from the repository menu, the tree's context menu of a folder (that folder only) and the command
 * `app.findUnusedFiles` (overlay `unused-files`, `o.folder`).
 *
 * Every file but diagrams starts ticked: the report exists to clean up. Ticks stay while the report updates (the tree
 * changed, a page now links to a file); files that appear later start unticked. A delete whose plan warns about links
 * (a page linked a file since the list was made) goes through the structural preview instead. "Delete N files" deletes them as one change through
 * the workspace (`plan({ kind: 'delete' })`), so the toast offers Undo and on desktop the files go to the trash. Only
 * links in pages count, so a file another tool uses (a site's logo in its config) shows too: the note says so.
 */
export function UnusedFiles({ folder, onClose }: { readonly folder: RepoPath | null; readonly onClose: () => void }) {
  const services = useServices();
  const tree = useObservable(services.workspace.tree);
  const [view, setView] = useState<UnusedFilesView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * The ticked files. The first list ticks every file but diagrams (a diagram may be a document of its own that no page
   * shows, made with New diagram); files that appear later start unticked (an image written just before the page link
   * that will use it). `seen`: every file listed so far.
   */
  const [pick, setPick] = useState<{ readonly loaded: boolean; readonly seen: ReadonlySet<RepoPath>; readonly ticked: ReadonlySet<RepoPath> }>({
    loaded: false,
    seen: new Set(),
    ticked: new Set(),
  });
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
        setPick((p) => {
          const fresh = v.files.filter((f) => !p.seen.has(f.path));
          if (!v.complete || fresh.length === 0) return p.loaded || !v.complete ? p : { ...p, loaded: true };
          const ticked = new Set(p.ticked);
          if (!p.loaded) for (const f of fresh) if (!isDiagramFileName(f.name)) ticked.add(f.path);
          return { loaded: true, seen: new Set([...p.seen, ...fresh.map((f) => f.path)]), ticked };
        });
      },
      (e: unknown) => alive && setLoadError(describeError(e).message),
    );
    return () => {
      alive = false;
    };
  }, [services, folder, treeVersion, attempt]);

  const files = view?.files ?? [];
  const selected = files.filter((f) => pick.ticked.has(f.path));
  const selectedBytes = selected.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0);
  const where = view?.displayFolder ?? '';

  const toggle = (path: RepoPath, on: boolean) =>
    setPick((p) => {
      const ticked = new Set(p.ticked);
      if (on) ticked.add(path);
      else ticked.delete(path);
      return { ...p, ticked };
    });
  const toggleAll = (on: boolean) => setPick((p) => ({ ...p, ticked: on ? new Set(files.map((f) => f.path)) : new Set() }));

  const open = (f: UnusedFile) => {
    onClose();
    navigate(isDiagramFileName(f.name) ? { screen: 'diagram', path: f.path } : { screen: 'file', path: f.path });
  };

  const remove = async () => {
    if (busy || selected.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const targets = selected.map((f) => f.path);
      const plan = await services.workspace.plan({ kind: 'delete', targets });
      onClose();
      // A page linked one of them since the list was made (the plan reads the pages as they are now): the usual
      // preview names the links that would break, and nothing goes without a second press.
      if (plan.warnings.length > 0) await continueWithPlan(services, plan, { affects: targets, forcePreview: true, destructive: true, confirmLabel: 'Delete' });
      // The toast says what went and offers Undo (StructureHost).
      else await applyPlan(services, plan, { affects: targets });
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
                  isSelected={pick.ticked.has(f.path)}
                  onChange={(on) => toggle(f.path, on)}
                  aria-label={f.folder ? `${f.name}, ${f.folder}` : f.name}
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
          <span>
            Only links in pages count, not front matter, full web addresses or other tools. Before you delete a file, check that nothing else uses it, such as
            your site&apos;s logo. Diagrams start unticked: they may be documents of their own.
          </span>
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
        {loadError !== null && view !== null ? <p className="ge-unused__error">{`The list may be out of date: ${loadError}`}</p> : null}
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
