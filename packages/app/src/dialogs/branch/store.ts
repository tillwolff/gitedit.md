import { create } from 'zustand';
import type { BranchListItem } from '../../services/types';

/**
 * Which branch dialog is open (FR-GIT-04, FR-GIT-05). One at a time, rendered by `BranchDialogHost` at the app root
 * so it survives the menu or picker that opened it closing.
 */
export type BranchDialog =
  /** "New branch…" (Branch menu): name with the configured prefix, start point, switch to it, carry or stash. */
  | { readonly kind: 'new-branch'; readonly initialName?: string; readonly start?: string }
  /** Switch prompt for callers outside the picker: what to do with uncommitted changes (FR-GIT-04). */
  | {
      readonly kind: 'switch';
      readonly name: string;
      /** The last attempt to carry the changes failed (`DIRTY_WORKTREE`): only stashing can open the branch. */
      readonly carryFailed?: boolean;
    }
  /**
   * Delete confirmation (FR-GIT-04): a local branch (default; with a `remoteCopy` it offers to delete that too, and a
   * `worktree` folder is removed first) or a remote one (`kind: 'remote'`). `onDeleted` lets the opener refresh its list.
   */
  | {
      readonly kind: 'delete';
      readonly branch: Pick<BranchListItem, 'name' | 'ahead' | 'behind' | 'isProtected'> &
        Partial<Pick<BranchListItem, 'kind' | 'remote' | 'remoteCopy' | 'worktree'>>;
      readonly onDeleted?: (name: string) => void;
    }
  /**
   * FR-GIT-05 "Start a change" on a protected branch: `edit` (entered Edit/Source on it), `commit` (committing to
   * it), `push` (the push was refused as protected), `menu` (asked for it).
   */
  | { readonly kind: 'start-change'; readonly reason: 'edit' | 'commit' | 'push' | 'menu'; readonly pagePath?: string | null };

interface BranchDialogState {
  readonly dialog: BranchDialog | null;
  /** Increments with every open (keys the dialog so its form state starts fresh). */
  readonly seq: number;
  open(d: BranchDialog): void;
  close(d?: BranchDialog): void;
}

export const useBranchDialogStore = create<BranchDialogState>()((set) => ({
  dialog: null,
  seq: 0,
  open: (dialog) => set((s) => ({ dialog, seq: s.seq + 1 })),
  close: (d) => set((s) => (d && s.dialog !== d ? s : { dialog: null })),
}));

/** Opens a branch dialog (closes whichever was open). */
export function openBranchDialog(d: BranchDialog): void {
  useBranchDialogStore.getState().open(d);
}

export function closeBranchDialog(d?: BranchDialog): void {
  useBranchDialogStore.getState().close(d);
}

/**
 * FR-GIT-05 entry point for other screens (Changes commit on a protected branch, guided action `start-branch` of a
 * `PROTECTED_BRANCH` error): opens the "Start a change" dialog.
 */
export function openStartChange(o: { readonly reason?: 'edit' | 'commit' | 'push' | 'menu'; readonly pagePath?: string | null } = {}): void {
  openBranchDialog({ kind: 'start-change', reason: o.reason ?? 'menu', pagePath: o.pagePath ?? null });
}
