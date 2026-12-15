import type { EventSource, Observable, RelPath } from '@gitedit/platform';
import type { CanonicalDocument, RepoStyle } from '@gitedit/md-bridge';
import type { TextEdit, Position } from '@gitedit/text';

/**
 * The editor (D-07, D-08): WYSIWYG (ProseMirror projection) and Source (CodeMirror 6) on ONE canonical state
 * (`CanonicalDocument` from md-bridge). Read mode is rendered HTML (`@gitedit/render`), not an editor.
 *
 * Mode switching keeps cursor and scroll where possible (FR-EDIT-01): scroll is anchored on the top visible block
 * (`topVisibleOffset` → `scrollToOffset`), the WYSIWYG cursor maps through the atom source map (a cursor inside markup
 * snaps to the nearest atom). Undo/redo is the canonical history in every mode (FR-EDIT-15).
 *
 * The typing path never waits (NFR-03): p95 keystroke-to-paint < 16 ms; printing + block re-parse + verify < 1 ms.
 */
export type EditorMode = 'wysiwyg' | 'source';

export type MarkType = 'bold' | 'italic' | 'strike' | 'code' | 'link';

export type BlockType = 'paragraph' | 'heading1' | 'heading2' | 'heading3' | 'bulletList' | 'orderedList' | 'taskList' | 'quote';

export type SlashItemId =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'quote'
  | 'divider'
  | 'table'
  | 'code'
  | 'alert'
  | 'details'
  | 'mermaid'
  | 'math'
  | 'image'
  | 'drawio';

export interface SlashItem {
  readonly id: SlashItemId;
  readonly group: 'Text' | 'Insert';
  readonly label: string;
  /** Markdown hint shown on the right (mono). */
  readonly hint: string;
  /** Icon name from the UI kit, or a text glyph (`H1`, `1.`). */
  readonly icon: { readonly kind: 'icon'; readonly name: string } | { readonly kind: 'glyph'; readonly text: string; readonly mono?: boolean };
  /** Extra filter keywords. */
  readonly keywords?: readonly string[];
}

export interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** What the chrome renders around the editor surface. Updated synchronously after each transaction (rects in the next frame). */
export interface EditorViewState {
  readonly mode: EditorMode;
  readonly focused: boolean;
  /** 1-based source position of the caret ("Ln 47, Col 2"). */
  readonly cursor: Position;
  /** Canonical selection (UTF-16 offsets into the LF text). */
  readonly offsets: { readonly anchor: number; readonly head: number };
  readonly selection: {
    readonly empty: boolean;
    readonly marks: Readonly<Record<MarkType, boolean>>;
    readonly blockType: BlockType | null;
    /** Viewport rect of the selection (positions the floating toolbar). */
    readonly anchorRect: Rect | null;
  };
  /** Block under the pointer or holding the caret (block handle). */
  readonly activeBlock: { readonly id: string; readonly rect: { readonly left: number; readonly top: number; readonly height: number } } | null;
  readonly slashMenu: {
    readonly query: string;
    readonly activeIndex: number;
    readonly items: readonly SlashItem[];
    readonly anchorRect: { left: number; top: number; bottom: number };
  } | null;
  /** The caret is in a table (table toolbar). */
  readonly inTable: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly dirty: boolean;
  readonly readOnly: boolean;
}

export type EditorEvent =
  | {
      readonly type: 'change';
      readonly edits: readonly TextEdit[];
      readonly text: string;
      readonly selection: { readonly anchor: number; readonly head: number };
      /** Where the change came from (`wysiwyg`, `text` for Source mode and API edits, `undo`, `redo`). */
      readonly origin: 'wysiwyg' | 'text' | 'undo' | 'redo';
    }
  | { readonly type: 'selection'; readonly selection: { readonly anchor: number; readonly head: number }; readonly cursor: Position }
  | { readonly type: 'mode-change'; readonly mode: EditorMode }
  | { readonly type: 'save-request' }
  | { readonly type: 'mode-toggle-request' }
  | { readonly type: 'quick-open-request' }
  | { readonly type: 'navigate'; readonly href: string }
  | { readonly type: 'link-picker-request'; readonly initialQuery: string }
  | { readonly type: 'block-menu-request'; readonly blockId: string }
  | { readonly type: 'language-picker-request'; readonly blockId: string; readonly current: string | null }
  /** A click on an embedded draw.io diagram or its "Edit diagram" button (FR-DIO-05); `assetPath` is repository-relative. */
  | { readonly type: 'diagram-edit-request'; readonly assetPath: RelPath }
  /**
   * The pointer moved onto an embedded draw.io diagram, or its "Edit diagram" button got the focus: a click may follow,
   * so the app may start the diagram editor now (D-30, T26). Once per entry, never while the button keeps the focus.
   */
  | { readonly type: 'diagram-edit-intent'; readonly assetPath: RelPath }
  | { readonly type: 'correction'; readonly blocks: readonly string[] }
  | { readonly type: 'error'; readonly message: string }
  /** An action button of the problem card was pressed (FR-CHECK-08); `action` is the {@link EditorProblemAction} id. */
  | { readonly type: 'problem-action'; readonly id: string; readonly action: string }
  /**
   * A button the app added to the selection toolbar was pressed ({@link EditorController.setSelectionActions}; Agent,
   * FR-AI-32): the canonical selection and the toolbar's viewport rect, to anchor a popover.
   */
  | { readonly type: 'selection-action'; readonly id: string; readonly selection: { readonly from: number; readonly to: number }; readonly rect: Rect | null }
  /** A fix button of the problem card applied fix `fixIndex` (one undo step, FR-CHECK-08). */
  | { readonly type: 'problem-fix'; readonly id: string; readonly fixIndex: number }
  /**
   * Problems whose range an edit touched (FR-CHECK-03): they are no longer shown and are reported once. A problem
   * fixed through {@link ProblemsController.applyFix} is not reported here.
   */
  | { readonly type: 'problems-changed'; readonly ids: readonly string[] };

export type TableOp =
  | 'addRowBefore'
  | 'addRowAfter'
  | 'addColumnBefore'
  | 'addColumnAfter'
  | 'deleteRow'
  | 'deleteColumn'
  | 'deleteTable'
  | 'moveRowUp'
  | 'moveRowDown'
  | 'moveColumnLeft'
  | 'moveColumnRight'
  | 'alignLeft'
  | 'alignCenter'
  | 'alignRight'
  | 'alignNone'
  | 'formatTable';

export type EditorCommand =
  | { readonly type: 'toggleMark'; readonly mark: Exclude<MarkType, 'link'> }
  | { readonly type: 'setLink'; readonly href: string | null; readonly text?: string }
  | { readonly type: 'setBlockType'; readonly blockType: BlockType }
  | { readonly type: 'insertBlock'; readonly item: SlashItemId; readonly afterBlockId?: string; readonly template?: string }
  | { readonly type: 'moveBlock'; readonly blockId: string; readonly toIndex: number }
  | { readonly type: 'deleteBlock'; readonly blockId: string }
  | { readonly type: 'setCodeLanguage'; readonly blockId: string; readonly language: string | null }
  | { readonly type: 'editRawBlock'; readonly blockId: string }
  | { readonly type: 'insertText'; readonly text: string }
  | { readonly type: 'insertMarkdown'; readonly markdown: string }
  | { readonly type: 'table'; readonly op: TableOp }
  | { readonly type: 'indent' | 'outdent' }
  | { readonly type: 'undo' | 'redo' }
  | { readonly type: 'slash'; readonly op: 'open' | 'close' | 'choose' | 'up' | 'down' | 'left' | 'right'; readonly query?: string }
  | { readonly type: 'pastePlain' }
  | { readonly type: 'formatPage' }
  | { readonly type: 'selectAll' };

/** Starter templates of the Mermaid block (FR-EDIT-07). */
export type MermaidTemplate = 'flowchart' | 'sequence' | 'class' | 'state' | 'er' | 'gantt';

/** Result of a live Mermaid preview (structurally the `MermaidRenderResult` of `@gitedit/render`). */
export interface MermaidPreview {
  /** Sanitized SVG markup (inserted through {@link EditorHost.trustedHtml}) ... */
  readonly svg?: string;
  /** ... or a ready DOM node (e.g. a shadow-root host from `@gitedit/render/dom`). */
  readonly node?: Node;
  readonly ariaLabel?: string;
  /** `line` is the 1-based line inside the diagram source. */
  readonly error?: { readonly message: string; readonly line: number };
}

/**
 * The app's decision about images from other websites (setting "Images from other websites", Q-28). Structurally the
 * `RemoteImageGate` of `@gitedit/render/dom`, so Read mode and the editor share one: an image loaded in one is loaded
 * in the other.
 */
export interface RemoteImageGate {
  /** `load`: remote images load as usual; `click-to-load`: each waits behind a placeholder until it is pressed. */
  readonly mode: 'load' | 'click-to-load';
  /** The user already loaded this image URL (or every image) on this page. */
  isLoaded(url: string): boolean;
  /** The user pressed a placeholder: the image at `url`, or every image of the page (`null`). */
  load(url: string | null): void;
  /**
   * An address an AI edit added (FR-AI-13): such an image waits behind its placeholder whatever `mode` says, until it
   * is pressed. Returns who added it (`Chat`, an AI tool's name) for the placeholder's note, `null` for other images.
   */
  held?(url: string): string | null;
}

/** Services the editor needs from the app (links, assets, previews). All async work happens off the typing path. */
export interface EditorHost {
  /** Page and heading suggestions for the link picker (FR-EDIT-10), from quick-open data. `href` is relative to the page. */
  suggestLinks(query: string): Promise<readonly { readonly label: string; readonly detail: string; readonly href: string }[]>;
  /** Stores a pasted/dropped/picked file per the asset strategy and returns the Markdown to insert (FR-EDIT-12). */
  insertAsset(file: {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly mime: string;
    readonly pasted: boolean;
  }): Promise<{ readonly markdown: string }>;
  /** "Image or file" in the slash menu: a file picker (default: a hidden `<input type=file>`). */
  pickFiles?(): Promise<readonly File[]>;
  /** "draw.io diagram" (insert only, FR-DIO-03/04): creates the asset and returns the Markdown to insert. */
  createDiagram?(): Promise<{ readonly markdown: string } | null>;
  /**
   * The format `createDiagram` creates, without the leading dot (`drawio.svg`, `drawio.png`, `drawio`; repo config
   * `diagrams.defaultFormat`): the slash menu's draw.io item shows it (default `.drawio.png`, FR-DIO-03/04).
   */
  diagramFormat?(): string;
  /** Live Mermaid preview (the `MermaidRenderer` of `@gitedit/render` behind a sandbox, FR-EDIT-07). */
  renderMermaidPreview?(source: string, o: { readonly signal: AbortSignal }): Promise<MermaidPreview>;
  /**
   * KaTeX preview HTML (trusted renderer output) or a node; throws on invalid TeX, or while the renderer is not loaded
   * yet (then call {@link EditorController.refreshMath} once it is; FR-EDIT-08). The same goes for a formula the host
   * renders later another way (the app's MathJax fallback for TeX KaTeX rejects, F26): it throws until the result is
   * there, then the host calls `refreshMath` (inline formulas, math blocks and the open formula popover render again).
   */
  renderMathPreview?(tex: string, display: boolean): string | Node;
  /**
   * Language list for the code block picker (default: `@codemirror/language-data`); its search matches `aliases` (other
   * names) and `extensions` (file extensions) too, a name before an extension.
   */
  codeLanguages?(): readonly { readonly id: string; readonly label: string; readonly aliases?: readonly string[]; readonly extensions?: readonly string[] }[];
  /** URL for images in WYSIWYG (same scheme as Read mode); `path` is repository-relative. */
  assetUrl(path: RelPath): string;
  /**
   * Images from other websites (`http(s)` URLs written in the page; Q-28, NFR-08). Asked on every image render; with
   * `click-to-load` such an image shows a placeholder ("Image from cdn.example. Press to load") instead of making a
   * request, until the user presses it (or Enter on the selected image). Call {@link EditorController.refreshImages}
   * when the answer changes (the setting, an image loaded in Read mode). Absent: remote images load.
   */
  remoteImages?(): RemoteImageGate;
  /**
   * "Download into repo" (F15, FR-ASSET-01): fetches the image at `url` (an image from another website, as the browser
   * resolves it) once, stores it in the repository per the asset settings and returns the `src` to write instead
   * (relative to the page). The image's popover (Enter or double-click on the image) offers it for every image from
   * another website; the editor then points each image of the page that loads `url` at the copy, as one undo step.
   * Rejects with a message the popover shows. `signal` aborts when the popover closes (reject with `CANCELLED`; nothing
   * is shown). Absent: the popover does not offer it.
   */
  downloadImage?(url: string, o: { readonly alt: string; readonly signal?: AbortSignal }): Promise<{ readonly src: string }>;
  /** Wraps trusted renderer HTML for `innerHTML` (the app's `gitedit-html` Trusted Types policy). */
  trustedHtml?(html: string): unknown;
  /** Copies text to the clipboard (default: `navigator.clipboard.writeText`). */
  copyText?(text: string): Promise<void> | void;
}

/**
 * A change mark (FR-AI-27, D-36): a canonical range that an AI edit (`ai`) or another program while the page was open
 * (`external`) inserted or replaced, who made it (`by`: the AI's name) and when (ISO).
 */
export interface EditorChangeMark {
  readonly id: string;
  readonly kind: 'ai' | 'external';
  readonly from: number;
  readonly to: number;
  readonly by: string;
  readonly at: string;
}

/** A button the app adds at the end of the selection toolbar ("Agent", FR-AI-32). */
export interface EditorSelectionAction {
  readonly id: string;
  readonly label: string;
  /** "Press to …" hover hint. */
  readonly hint: string;
  readonly icon?: 'chat';
  /** Opens a popover (`aria-haspopup="dialog"`). */
  readonly popup?: boolean;
}

export interface EditorOptions {
  readonly parent: HTMLElement;
  readonly document: CanonicalDocument;
  readonly mode: EditorMode;
  readonly path: RelPath;
  readonly style: RepoStyle;
  readonly host: EditorHost;
  readonly readOnly?: boolean;
  readonly spellcheck?: { readonly enabled: boolean; readonly languages?: readonly string[] };
  /** Source mode: soft wrap long lines in the view only (Source.md: the file is not changed). Default `true`. */
  readonly softWrap?: boolean;
  /** Built-in chrome (selection toolbar, block handle, slash menu, pickers). Default `true`. */
  readonly chrome?: boolean;
  /** Initial selection and scroll (FR-EDIT-01). */
  readonly position?: EditorPosition;
  /** Accessible label of the editing surface. Default "Page editor" / "Markdown source". */
  readonly label?: string;
}

/** A place in the page in canonical UTF-16 offsets (matches the app's `PagePosition`). */
export interface EditorPosition {
  readonly topOffset?: number;
  readonly selection?: { readonly anchor: number; readonly head: number };
}

export interface FindState {
  readonly query: string;
  readonly matches: number;
  /** 1-based index of the current match, 0 when none is selected. */
  readonly current: number;
  readonly caseSensitive: boolean;
  readonly regexp: boolean;
  readonly open: boolean;
}

export interface FindController {
  readonly state: Observable<FindState>;
  /** Opens the find bar of the built-in chrome (Mod-F). */
  open(o?: { replace?: boolean }): void;
  setQuery(q: string, o?: { caseSensitive?: boolean; regexp?: boolean }): void;
  next(): void;
  previous(): void;
  /** Replacements go through the printer (WYSIWYG) or CodeMirror (Source). */
  replace(replacement: string): void;
  replaceAll(replacement: string): void;
  close(): void;
}

/** Problem severity: errors are underlined wavy red, warnings wavy amber, info dotted grey (FR-CHECK-07). */
export type ProblemSeverity = 'error' | 'warning' | 'info';

/** A fix button of the problem card. */
export interface EditorProblemFix {
  /** Button text ("Change to GitHub", or a spelling suggestion). */
  readonly label: string;
  /** Text edits in the same text as the problem's range (non-overlapping), applied as one undo step. */
  readonly edits: readonly TextEdit[];
  /** Hover hint; default `Press to apply “label”`. */
  readonly hint?: string;
}

/** A secondary button of the problem card ("Ignore once", "Add to project dictionary"). */
export interface EditorProblemAction {
  /** Reported in the `problem-action` event. */
  readonly id: string;
  readonly label: string;
  /** Hover hint; default "Press to " + the label with a lower-case first letter. */
  readonly hint?: string;
}

/**
 * A problem shown in the editor (Checks, FR-CHECK-06..08): a wavy underline in WYSIWYG and Source and a hover card.
 * Structurally a subset of the checks problem model; the editor does not depend on `@gitedit/checks` (D-33).
 */
export interface EditorProblem {
  readonly id: string;
  /** UTF-16 offsets into the canonical text when {@link ProblemsController.set} is called; empty ranges are not shown. */
  readonly from: number;
  readonly to: number;
  readonly severity: ProblemSeverity;
  /** Rule id, shown in mono in the card (`spelling/misspelled`). */
  readonly rule: string;
  /** One plain sentence. */
  readonly message: string;
  /** Fix buttons; the first one is the primary button. */
  readonly fixes: readonly EditorProblemFix[];
  /** Secondary buttons; pressing one emits `problem-action`. */
  readonly actions: readonly EditorProblemAction[];
}

export interface ProblemsState {
  /** Problems shown (after edits removed the ones they touched). */
  readonly count: number;
  /** The problem whose card is open, or the one last revealed while the selection has not moved since. */
  readonly activeId: string | null;
}

/**
 * Problems in the editor (FR-CHECK-06, 07, 08). They are kept in canonical offsets and mapped through every change
 * (`@gitedit/text` `mapRange`); an edit that touches a problem's range removes it and reports it once
 * (`problems-changed`). Keys in both modes: `F8` / `Shift-F8` go to the next / previous problem and open its card,
 * `Mod-.` opens the card of the problem at the cursor (focus on its first button), `Escape` closes the card.
 */
export interface ProblemsController {
  /**
   * Replaces the problems (offsets in the current canonical text). Unchanged problems keep their decorations.
   * `known`: ids of further problems the app still has for the page but does not show (outdated ones). A problem an
   * edit removed comes back when an undo or redo restores the text it was removed from (B8), but with `known` only
   * while it is among `problems` or `known`: one the app dropped since (ignored, rule turned off, checked again) does
   * not. Without `known` every removed problem may come back.
   */
  set(problems: readonly EditorProblem[], o?: { readonly known?: Iterable<string> }): void;
  readonly state: Observable<ProblemsState>;
  /** Selects the next problem after the active one or the cursor (wrapping) and opens its card; `false` when there is none. */
  next(): boolean;
  previous(): boolean;
  /** Selects the problem's range, scrolls it into view (centered when it was off screen) and optionally opens the card. */
  reveal(id: string, o?: { readonly openCard?: boolean }): boolean;
  /**
   * Applies fix `fixIndex` as one history event (`userEvent: 'input.fix'`). Refuses (`false`) when the text at the
   * problem or at the fix's edits changed since `set`, the fix does not exist or the editor is read-only.
   */
  applyFix(id: string, fixIndex: number): boolean;
}

export interface EditorController {
  readonly state: Observable<EditorViewState>;
  readonly events: EventSource<EditorEvent>;
  readonly find: FindController;
  /** Checks problems: underlines, hover card, F8 navigation and fixes (FR-CHECK-06..08). */
  readonly problems: ProblemsController;
  readonly document: CanonicalDocument;
  readonly mode: EditorMode;
  setMode(mode: EditorMode): void;
  exec(command: EditorCommand): boolean;
  focus(): void;
  /** Canonical offset of the top visible block (scroll anchoring across modes). */
  topVisibleOffset(): number;
  scrollToOffset(offset: number, o?: { align?: 'start' | 'center' }): void;
  scrollToHeading(anchor: string): void;
  /** What is on screen now (selection + top visible block). */
  position(): EditorPosition;
  /** Goes to a position (caret and scroll); `selection` wins for the caret, `topOffset` for the scroll. */
  setPosition(position: EditorPosition): void;
  /** Replaces the whole text as one undoable change (e.g. "Load from disk"). */
  replaceText(text: string, o?: { userEvent?: string }): void;
  /**
   * The document's projection changed without a text change (`CanonicalDocument.setConflicts`, FR-GIT-03): the WYSIWYG
   * view takes it now, or when it shows again.
   */
  syncProjection(): void;
  setReadOnly(readOnly: boolean): void;
  setStyle(style: RepoStyle): void;
  setSoftWrap(on: boolean): void;
  /**
   * The browser's own spellchecker on the editing surfaces (the `spellcheck` attribute of WYSIWYG and Source), live.
   * The app turns it off once its own spelling results are shown, so words are never underlined twice (FR-CHECK-07).
   * Starts as `options.spellcheck.enabled` (default on); nested code editors never spellcheck.
   */
  setNativeSpellcheck(on: boolean): void;
  /**
   * Reloads images whose file changed (all images without `paths`): image URLs are resolved again through
   * {@link EditorHost.assetUrl}, which may carry a new cache-busting token (a saved diagram, FR-DIO-05), and
   * {@link EditorHost.remoteImages} is asked again (without `paths`), so a changed setting shows at once.
   */
  refreshImages(paths?: readonly RelPath[]): void;
  /**
   * Renders every formula again through {@link EditorHost.renderMathPreview} (inline math, math block previews and
   * the open formula popover's preview). Call it when the host's renderer becomes available after the editor was
   * created (a lazily loaded KaTeX), or has finished a formula it renders later (MathJax, F26): until then the
   * formulas show their TeX as an error (FR-EDIT-08).
   */
  refreshMath(): void;
  /**
   * Change marks (FR-AI-27, D-36): a bar beside each changed block in WYSIWYG and each changed line in Source (solid
   * purple for AI, dashed in the git "modified" colour for changes outside GitEdit.md), with a hover card. The app
   * sends the whole list again whenever it changes (it maps the marks through edits).
   */
  setChangeMarks(marks: readonly EditorChangeMark[]): void;
  /** Buttons at the end of the selection toolbar (FR-AI-32); pressing one emits `selection-action`. */
  setSelectionActions(actions: readonly EditorSelectionAction[]): void;
  destroy(): void;
}
