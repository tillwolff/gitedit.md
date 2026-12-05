import { create } from 'zustand';
import type { EditPlanView } from '../../services/types';
import type { Route, ViewMode } from '../../router';

/**
 * Which structural dialog is open (FR-TREE-05..09). One at a time; opened from the page tree (row add button,
 * context menu, shortcuts, drag and drop), the page menu, the folder index and the folder menu, rendered by
 * `StructureHost` at the app root so it survives the screen change that closes a menu.
 */
export interface StructureTarget {
  /** Tree node id (`docs/guides/testing.md`, `docs/runbooks/`, `/`). */
  readonly nodeId: string;
  readonly kind: 'home' | 'page' | 'folderpage' | 'folder';
  readonly title: string;
  /** File or folder name on disk (`testing.md`, `runbooks`; home: `README.md`). */
  readonly name: string;
  /** Page file (`docs/runbooks/README.md`), `null` for plain folders. */
  readonly pagePath: string | null;
  /** Own path: the file, or the folder without trailing slash. */
  readonly path: string;
}

export type StructureDialog =
  /** New page in `folder`, or a child of `parent` (FR-TREE-06/07). */
  | {
      readonly kind: 'new-page';
      readonly folder: string;
      readonly folderLabel: string;
      readonly parent?: StructureTarget;
      readonly openIn?: 'read' | 'edit';
    }
  /** "New diagram" in `folder` (FR-DIO-03): asks for the file name, then opens the diagram editor. */
  | { readonly kind: 'new-diagram'; readonly folder: string; readonly folderLabel: string }
  | { readonly kind: 'rename'; readonly target: StructureTarget }
  | { readonly kind: 'move'; readonly target: StructureTarget }
  | { readonly kind: 'delete'; readonly target: StructureTarget }
  /** FR-TREE-08: offered after the last child of a folder page is removed, or picked from a menu. */
  | { readonly kind: 'to-leaf'; readonly target: StructureTarget; readonly offered: boolean }
  /** The WorkspaceEdit preview: files and links that will change, warnings, Apply / Cancel. */
  | { readonly kind: 'preview'; readonly plan: EditPlanView; readonly flow: EditFlowOptions };

/** How the flow continues after a plan is applied (see `flow.ts`). */
export interface EditFlowOptions {
  /** `result`: open the planned result (creates, duplicates). `follow` (default): follow only if the current page moved. */
  readonly navigate?: 'result' | 'follow' | 'none';
  readonly openIn?: ViewMode;
  /** Paths the edit moves, renames or deletes (files or folders). The current page follows them. */
  readonly affects?: readonly string[];
  /** Deletes: where to go when the current page is deleted. */
  readonly fallback?: Route;
  /** FR-TREE-08: folder-page node ids that may lose their last child. */
  readonly leafCandidates?: readonly string[];
  /** Preview dialog: extra explanation above the file list (e.g. Q-15 "switches guides to a custom order"). */
  readonly note?: string;
  readonly confirmLabel?: string;
  readonly destructive?: boolean;
  /** Preview even when the plan does not need confirmation (Q-15: switching a folder to a custom order). */
  readonly forcePreview?: boolean;
}

interface StructureState {
  readonly dialog: StructureDialog | null;
  /** Increments with every open (keys the dialog so its form state starts fresh). */
  readonly seq: number;
  open(d: StructureDialog): void;
  /** Closes `d` (default: whatever is open). A dialog opened in the meantime (e.g. the FR-TREE-08 offer) stays. */
  close(d?: StructureDialog): void;
}

export const useStructureStore = create<StructureState>()((set) => ({
  dialog: null,
  seq: 0,
  open: (dialog) => set((s) => ({ dialog, seq: s.seq + 1 })),
  close: (d) => set((s) => (d && s.dialog !== d ? s : { dialog: null })),
}));

export function openStructureDialog(d: StructureDialog): void {
  useStructureStore.getState().open(d);
}

export function closeStructureDialog(d?: StructureDialog): void {
  useStructureStore.getState().close(d);
}
