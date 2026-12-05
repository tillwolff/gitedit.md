import { create } from 'zustand';

/**
 * Transient UI state (Zustand; D-04). Domain state lives in AppServices observables — do not mirror it here.
 * Typical contents: what the status bar shows for the active editor, tree filter text, context-menu anchors.
 */
export interface UiState {
  /** Caret of the active editor ("Ln 47, Col 2"), null in Read mode. */
  readonly cursor: { readonly line: number; readonly column: number } | null;
  /**
   * Save state of the active page for the status bar (D-36: every edit is written; `saving` while a slow write keeps the
   * last change off the disk, `failed` while a write fails).
   */
  readonly saveState: 'saved' | 'saving' | 'failed' | 'readonly';
  /** Line ending / encoding of the active page. */
  readonly fileInfo: { readonly eolLabel: string; readonly encodingLabel: string } | null;
  /** Page tree filter (FR-TREE-12). */
  readonly treeFilter: string;
  /** Tree context menu anchor (Folder board: at the pointer). */
  readonly treeMenu: { readonly nodeId: string; readonly x: number; readonly y: number } | null;
  /**
   * A folder the shell asks to open (desktop: the command line, a second launch), handed to Welcome's opener so it
   * gets the same notices and prompts as Open folder… ({@link requestOpenRepository}).
   */
  readonly pendingOpen: string | null;
  setCursor(c: UiState['cursor']): void;
  setSaveState(s: UiState['saveState']): void;
  setFileInfo(f: UiState['fileInfo']): void;
  setTreeFilter(q: string): void;
  openTreeMenu(m: NonNullable<UiState['treeMenu']>): void;
  closeTreeMenu(): void;
  setPendingOpen(absPath: string | null): void;
}

export const useUiStore = create<UiState>()((set) => ({
  cursor: null,
  saveState: 'saved',
  fileInfo: null,
  treeFilter: '',
  treeMenu: null,
  pendingOpen: null,
  setCursor: (cursor) => set({ cursor }),
  setSaveState: (saveState) => set({ saveState }),
  setFileInfo: (fileInfo) => set({ fileInfo }),
  setTreeFilter: (treeFilter) => set({ treeFilter }),
  openTreeMenu: (treeMenu) => set({ treeMenu }),
  closeTreeMenu: () => set({ treeMenu: null }),
  setPendingOpen: (pendingOpen) => set({ pendingOpen }),
}));
