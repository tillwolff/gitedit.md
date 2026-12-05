import type { ComponentType } from 'react';
import type { PageEditSession, PageView } from '../services/types';

/**
 * Mount-point contract between the page screen (`screens/page/PageScreen.tsx`, owner: app/shell + page) and the Edit
 * (WYSIWYG) and Source views (`screens/page/edit/**`, `screens/page/source/**`, owner: editor team). FR-EDIT-01,
 * FR-EDIT-15, FR-REPO-09, D-36.
 *
 * The page screen owns everything around the editor body:
 * - the page header (breadcrumb, Read | Edit switch, "Markdown source" pill, Split toggle, page menu) and the notices
 *   under it (write failures, a file deleted on disk, edits replaced by a change made outside GitEdit.md);
 * - the {@link PageEditSession}: opened once when the page first enters Edit or Source, shared by both modes (mode
 *   switches never reopen it), closed when the page screen unmounts. It writes every change to the working tree
 *   shortly after it is made (D-36);
 * - the keyboard commands `page.write` (Mod+S: write now) and `page.toggleSource` (Mod+/), the status bar (cursor,
 *   save state, EOL/encoding), writing what is pending on `visibilitychange` and `pagehide`.
 *
 * A mode view renders only the body below the header (it fills the remaining height and scrolls itself) and must:
 * - mirror every canonical change with `session.update({ edits, text, selection })`;
 * - apply `session.incoming` events (changes made on disk, link rewrites, restores, fixes, AI edits);
 * - report the caret with `onCursorChange` (1-based, `null` when there is none) and what is on screen with
 *   `onPositionChange`, and honour `target` when it changes (mode switch, quick-open heading);
 * - leave `Mod+S`, `Mod+P` and `Mod+/` unhandled so the global command layer gets them (do not bind CodeMirror's
 *   `Mod-/` toggleComment). Extra commands go through `useCommand` from `shell/CommandLayer`.
 */
export interface PageModeViewProps {
  readonly mode: 'edit' | 'source';
  /** The page as last read (title, breadcrumbs, file info, rendered blocks for previews). */
  readonly page: PageView;
  /** The shared edit session of this page. */
  readonly session: PageEditSession;
  /**
   * The canonical text as last mirrored (`session.initial.text`, then every `session.update` and `incoming` event). A
   * view that mounts after another mode edited the page starts from this, not from `initial.text`.
   */
  currentText(): string;
  /**
   * Where to scroll and put the caret. A new object (identity) means "go there now": set on mount from the previous
   * mode's position, and when the user picks a heading in quick open. `null`: start at the top.
   */
  readonly target: PagePosition | null;
  /** Source mode split preview on/off (`settings.sourceSplit`, toggled by the header's Split button). */
  readonly split: boolean;
  /** Status bar caret `Ln 47, Col 2` (1-based, UTF-16 columns + 1); `null` hides it. */
  onCursorChange(cursor: { readonly line: number; readonly column: number } | null): void;
  /** What is on screen, so the next mode can restore it (FR-EDIT-01: keep cursor and scroll where possible). */
  onPositionChange(position: PagePosition): void;
}

/** A place in the page, in canonical UTF-16 offsets (CONTRIBUTING "Text and offsets"). */
export interface PagePosition {
  /** Offset of the first visible block (Read reports the block's `data-src-from`). */
  readonly topOffset?: number;
  /** Caret / selection, when the mode has one. */
  readonly selection?: { readonly anchor: number; readonly head: number };
  /** Heading anchor without `#` (`deploy-steps`); wins over `topOffset`. */
  readonly anchor?: string;
}

export type PageModeView = ComponentType<PageModeViewProps>;

/** Pages whose next editor takes the keyboard focus (FR-TREE-06). */
const focusOnOpen = new Set<string>();

/**
 * The next editor that opens on `path` takes the keyboard focus, with the caret at the end of the page: a page just
 * created (FR-TREE-06) is typed into at once, instead of the focus going back to what opened the dialog.
 */
export function focusEditorOnOpen(path: string): void {
  focusOnOpen.add(path);
}

/** Whether the editor opening on `path` takes the focus ({@link focusEditorOnOpen}); asking clears it. */
export function takeFocusOnOpen(path: string): boolean {
  return focusOnOpen.delete(path);
}
