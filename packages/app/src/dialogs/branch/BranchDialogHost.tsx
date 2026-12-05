import { useEffect } from 'react';
import { useObservable, useServices } from '../../services/context';
import { useLocation } from '../../router';
import { useCommand } from '../../shell/CommandLayer';
import { DeleteBranchDialog } from './DeleteBranchDialog';
import { NewBranchDialog } from './NewBranchDialog';
import { StartChangeDialog } from './StartChangeDialog';
import { SwitchBranchDialog } from './SwitchBranchDialog';
import { openBranchDialog, useBranchDialogStore, type BranchDialog } from './store';
import './branch.css';

/**
 * Protected branches "Start a change" was already offered for in this session: once per branch of each repository
 * (`<repository>\0<branch>`; every repository opened in the window has a `main` of its own).
 */
const offeredFor = new Set<string>();

/** Tests: forget which branches were offered "Start a change". */
export function resetStartChangeOffers(): void {
  offeredFor.clear();
}

/**
 * Mount point of the branch dialogs (rendered once at the app root, next to the overlays): New branch, the switch
 * prompt, Delete branch and Start a change ({@link useBranchDialogStore}). Toasts go to the app's toast region.
 *
 * FR-GIT-05: entering Edit or Source on a protected branch (`git.currentIsProtected`, e.g. `main`) offers "Start a
 * change" once per branch of each repository and session; "Keep editing on main" dismisses it.
 *
 * Commands: `git.newBranch` (New branch…), `git.startChange` (Start a change…).
 */
export function BranchDialogHost() {
  const services = useServices();
  const dialog = useBranchDialogStore((s) => s.dialog);
  const seq = useBranchDialogStore((s) => s.seq);
  const close = useBranchDialogStore((s) => s.close);
  const git = useObservable(services.git.state);
  const pageMode = useObservable(services.settings.value).pageMode;
  const repository = useObservable(services.repositories.current)?.id ?? null;
  const { route, overlay } = useLocation();

  // The URL names a mode only to ask for one (FR-EDIT-01); without it the page shows in the app-wide mode.
  const editingPath = route.screen === 'page' && (route.mode ?? pageMode) !== 'read' ? route.path : null;
  const protectedBranch = git?.currentIsProtected && git.branch ? git.branch : null;
  useEffect(() => {
    if (!editingPath || !protectedBranch || !repository || overlay) return;
    const key = `${repository}\0${protectedBranch}`;
    if (offeredFor.has(key) || useBranchDialogStore.getState().dialog) return;
    offeredFor.add(key);
    openBranchDialog({ kind: 'start-change', reason: 'edit', pagePath: editingPath });
  }, [editingPath, protectedBranch, repository, overlay]);

  useCommand({
    id: 'git.newBranch',
    title: 'New branch…',
    enabled: () => services.git.state.get() !== null,
    run: () => openBranchDialog({ kind: 'new-branch' }),
  });
  useCommand({
    id: 'git.startChange',
    title: 'Start a change…',
    enabled: () => services.git.state.get() !== null,
    run: () => openBranchDialog({ kind: 'start-change', reason: 'menu', pagePath: editingPath }),
  });

  if (!dialog) return null;
  return <DialogSwitch key={seq} dialog={dialog} onClose={() => close(dialog)} />;
}

function DialogSwitch({ dialog, onClose }: { readonly dialog: BranchDialog; readonly onClose: () => void }) {
  switch (dialog.kind) {
    case 'new-branch':
      return (
        <NewBranchDialog
          {...(dialog.initialName !== undefined ? { initialName: dialog.initialName } : {})}
          {...(dialog.start ? { start: dialog.start } : {})}
          onClose={onClose}
        />
      );
    case 'switch':
      return <SwitchBranchDialog name={dialog.name} {...(dialog.carryFailed ? { carryFailed: true } : {})} onClose={onClose} />;
    case 'delete':
      return <DeleteBranchDialog branch={dialog.branch} {...(dialog.onDeleted ? { onDeleted: dialog.onDeleted } : {})} onClose={onClose} />;
    case 'start-change':
      return <StartChangeDialog reason={dialog.reason} pagePath={dialog.pagePath ?? null} onClose={onClose} />;
  }
}
