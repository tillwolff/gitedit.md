import { useEffect } from 'react';
import { ToastRegion } from '@gitedit/ui';
import { useServices } from '../../services/context';
import { repositoryReadOnly } from '../../services/readOnly';
import { navigate, parseLocation } from '../../router';
import { useUiStore } from '../../store';
import { useCommand } from '../../shell/CommandLayer';
import { nodeIdForPath } from '../../tree/model';
import { deleteNode, duplicateNode, renameNode } from './actions';
import { putBackSetAside } from '../branch/putBack';
import { followAiEdit, structureToasts, undoApplied } from './flow';
import { DeleteDialog } from './DeleteDialog';
import { MoveDialog } from './MoveDialog';
import { NewPageDialog } from './NewPageDialog';
import { NewDiagramDialog } from './NewDiagramDialog';
import { PreviewDialog } from './PreviewDialog';
import { RenameDialog } from './RenameDialog';
import { ToLeafDialog } from './ToLeafDialog';
import { useStructureStore, type StructureDialog } from './store';
import './structure.css';

/**
 * Mount point of the structural dialogs and their toasts (rendered once at the app root, next to the overlays):
 * - the open dialog from {@link useStructureStore} (new page, rename, move, delete, preview, FR-TREE-08 offer);
 * - toasts for applied WorkspaceEdits with **Undo** (`notifications` with an `undo-edit` action), copy
 *   confirmations and structural errors, and **Open page** for a page left while it waits for a choice (D-37); they
 *   are cleared when another repository opens (or the window goes back to Welcome);
 * - the screen following a page, folder or diagram an AI tool moved or renamed (FR-AI-24), as after the user's own move;
 * - the page commands shown in the page menu that work without it on the page screen (command registry): F2
 *   (Rename…), Del (Delete page…), Ctrl/⌘ D (Duplicate). The tree handles the same keys for its focused row.
 */
export function StructureHost() {
  const services = useServices();
  const dialog = useStructureStore((s) => s.dialog);
  const seq = useStructureStore((s) => s.seq);
  const close = useStructureStore((s) => s.close);

  useEffect(
    () =>
      services.notifications.subscribe((n) => {
        const action = n.action;
        if (action?.kind === 'undo-edit') {
          structureToasts.show({ title: n.message, action: { label: 'Undo', onAction: () => void undoApplied(services, action.targetId) } });
          return;
        }
        if (action?.kind === 'open-page') {
          const path = action.targetId;
          structureToasts.show({
            title: n.message,
            ...(n.kind === 'error' ? { tone: 'error' as const } : {}),
            action: { label: action.label, onAction: () => navigate({ screen: 'page', path, mode: 'edit' }) },
          });
          return;
        }
        // A failed task is reported by the flow that started it (its own error toast with the guided action).
        if (action?.kind === 'retry-task') return;
        // Changes a switch or merge set aside and could not put back, kept in a stash entry (FR-GIT-04): "Put my changes
        // back". Changes put back over what changed since: the files to sort out, in Changes (or the merge). Both stay.
        if (action?.kind === 'restore-stash' || action?.kind === 'open-changes' || action?.kind === 'open-merge') {
          const stash = { oid: action.targetId };
          structureToasts.show({
            title: n.message,
            tone: 'error',
            action: {
              label: action.label,
              onAction:
                action.kind === 'restore-stash'
                  ? () => void putBackSetAside(services, stash)
                  : () => navigate({ screen: action.kind === 'open-merge' ? 'merge' : 'changes' }),
            },
          });
          return;
        }
        // Everything else the services say (work put back or kept in a stash, a push that failed after its commit,
        // warnings of an applied change) would otherwise reach nobody.
        structureToasts.show({ title: n.message, ...(n.kind === 'error' ? { tone: 'error' as const } : {}) });
      }),
    [services],
  );

  // A page the chat or an MCP client moved or renamed stays on screen at its new path, and the index of a folder without
  // README.md it emptied goes to the nearest folder left (FR-AI-24).
  useEffect(() => services.ai.workspaceEdits.subscribe((e) => followAiEdit(e.plan, e.applied, e.tree)), [services]);

  // Toasts are about the repository they came from, and an error stays until it is dismissed: another repository (or
  // none, Welcome) starts without them.
  useEffect(() => {
    let shown = services.repositories.current.get()?.id ?? null;
    return services.repositories.current.subscribe((r) => {
      const id = r?.id ?? null;
      if (id === shown) return;
      shown = id;
      structureToasts.clear();
    });
  }, [services]);

  // Page shortcuts shown in the page menu (PageMenu.md §4: "They also work without the menu"). The tree handles the
  // same keys for its focused row and prevents their default, so these only run for the page on screen.
  const pageNode = () => {
    const { route, overlay } = parseLocation(location.hash);
    if (route.screen !== 'page' || overlay || useStructureStore.getState().dialog || useUiStore.getState().treeMenu) return null;
    const tree = services.workspace.tree.get();
    const id = tree ? nodeIdForPath(tree, route.path) : null;
    const node = id ? tree?.nodes.get(id) : undefined;
    return tree && node ? { tree, node } : null;
  };
  const isRoot = (t: NonNullable<ReturnType<typeof pageNode>>) => t.node.id === t.tree.rootId;
  // A read-only repository (the web app's, D-60): F2, Delete and Ctrl/⌘ D change nothing and leave their keys alone.
  const writable = () => repositoryReadOnly(services) === null;
  useCommand({
    id: 'page.rename',
    title: 'Rename page…',
    keys: ['F2'],
    enabled: () => writable() && pageNode() !== null,
    run: () => {
      const t = pageNode();
      if (t) renameNode(t.tree, t.node);
    },
  });
  useCommand({
    id: 'page.delete',
    title: 'Delete page…',
    keys: ['Delete'],
    enabled: () => {
      const t = writable() ? pageNode() : null;
      return t !== null && !isRoot(t);
    },
    run: () => {
      const t = pageNode();
      if (t) deleteNode(t.tree, t.node);
    },
  });
  useCommand({
    id: 'page.duplicate',
    title: 'Duplicate page',
    keys: ['Mod+D'],
    inEditable: false,
    enabled: () => {
      const t = writable() ? pageNode() : null;
      return t !== null && !isRoot(t);
    },
    run: () => {
      const t = pageNode();
      if (t) void duplicateNode(services, t.node);
    },
  });

  const onClose = (d: StructureDialog) => () => {
    close(d);
    // Focus goes back to the tree when the element that opened the dialog is gone (menu items, removed rows).
    setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const row = document.querySelector<HTMLElement>('[role="tree"] [role="treeitem"][tabindex="0"]');
      row?.focus();
    }, 0);
  };

  return (
    <>
      {dialog ? <DialogSwitch key={seq} dialog={dialog} onClose={onClose(dialog)} /> : null}
      <ToastRegion queue={structureToasts} />
    </>
  );
}

function DialogSwitch({ dialog, onClose }: { readonly dialog: StructureDialog; readonly onClose: () => void }) {
  switch (dialog.kind) {
    case 'new-page':
      return (
        <NewPageDialog
          folder={dialog.folder}
          folderLabel={dialog.folderLabel}
          {...(dialog.parent ? { parent: dialog.parent } : {})}
          {...(dialog.openIn ? { openIn: dialog.openIn } : {})}
          onClose={onClose}
        />
      );
    case 'new-diagram':
      return <NewDiagramDialog folder={dialog.folder} folderLabel={dialog.folderLabel} onClose={onClose} />;
    case 'rename':
      return <RenameDialog target={dialog.target} onClose={onClose} />;
    case 'move':
      return <MoveDialog target={dialog.target} onClose={onClose} />;
    case 'delete':
      return <DeleteDialog target={dialog.target} onClose={onClose} />;
    case 'to-leaf':
      return <ToLeafDialog target={dialog.target} offered={dialog.offered} onClose={onClose} />;
    case 'preview':
      return <PreviewDialog plan={dialog.plan} flow={dialog.flow} onClose={onClose} />;
  }
}
