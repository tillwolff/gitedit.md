import { defaultKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import { SearchQuery, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, search, setSearchQuery } from '@codemirror/search';
import { Annotation, Compartment, EditorSelection, EditorState, Transaction, type Extension, type StateEffect, type TransactionSpec } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type KeyBinding } from '@codemirror/view';
import { toChangeSpec } from '@gitedit/md-bridge';
import type { TextEdit } from '@gitedit/text';
import type { EditorContext } from './context';
import { codeSpellcheckOff, fencedCodeStyle, languages, sourceHighlight } from './cm';
import { cmProblemIds, cmProblems, type CMProblemsField } from './problem-decorations';
import { cmChangeMarks, cmChangeMarksEffect } from './change-marks';

/**
 * Source mode (FR-EDIT-01, Source.md): a CodeMirror 6 view on the canonical text. Lezer (`lang-markdown`) is used for
 * highlighting only and only ever sees the canonical LF text. Edits go to `CanonicalDocument.dispatch`; the canonical
 * history is the only one (FR-EDIT-15: Mod-Z calls the canonical undo, never CodeMirror's `history()`).
 */

const MIRROR = Annotation.define<boolean>();

export interface SourceHooks {
  onUpdate(): void;
  openFind(replace: boolean): void;
  onFocusChange(focused: boolean): void;
  /** Alt-F10: focus the selection toolbar (its app actions, FR-AI-32); `false` when there is none. */
  focusToolbar(): boolean;
  /** Esc: hide the selection toolbar; `false` when it does not show. */
  escapeToolbar(): boolean;
}

/** CodeMirror default keys minus Mod-/ (the global "Markdown source" toggle) and Mod-Enter. */
const sourceDefaultKeymap: readonly KeyBinding[] = defaultKeymap.filter((b) => b.key !== 'Mod-/');

/** Source.md §2.4 sizes; text, line height and the line-number column follow the text size (`--ge-ed-text-scale`). */
const theme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--ge-paper, #fff)',
    color: 'var(--ge-text-strong, #262626)',
    fontSize: 'calc(12.5px * var(--ge-ed-text-scale, 1))',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--ge-font-mono)', lineHeight: 'calc(22px * var(--ge-ed-text-scale, 1))', overflow: 'auto', scrollbarGutter: 'stable' },
  '.cm-content': { padding: '8px 0 40vh', caretColor: 'var(--ge-ink, #0a0a0a)' },
  '.cm-line': { padding: '0 16px 0 0' },
  '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'var(--ge-text-gutter, #767676)' },
  '.cm-lineNumbers .cm-gutterElement': {
    width: 'calc(48px * var(--ge-ed-text-scale, 1))',
    boxSizing: 'border-box',
    padding: '0 14px 0 0',
    textAlign: 'right',
  },
  '.cm-activeLine': { backgroundColor: 'var(--ge-surface-active-line, #f4f4f4)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--ge-surface-active-line, #f4f4f4)', color: 'var(--ge-ink, #0a0a0a)' },
  '.cm-cursor': { borderLeftColor: 'var(--ge-ink, #0a0a0a)', borderLeftWidth: '1.5px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'var(--ge-surface-selection, #d9d9d9)',
  },
  '.cm-searchMatch': { backgroundColor: 'var(--ge-surface-pressed, #e3e3e3)', outline: '1px solid var(--ge-border-strong, #d6d6d6)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--ge-surface-selection, #d9d9d9)', outline: '1px solid var(--ge-ink, #0a0a0a)' },
});

export class Source {
  readonly view: EditorView;
  readonly #wrap = new Compartment();
  readonly #editable = new Compartment();
  readonly #attrs = new Compartment();
  readonly #problems: CMProblemsField;
  readonly #lang: string | undefined;
  #local = false;
  /** Inside `#dispatch`: other dispatches (problem effects) wait until the view took its transactions. */
  #busy = false;
  #queued: StateEffect<unknown>[] = [];
  /** Inside `view.update` (see {@link Source.#holdSelectionChange}). */
  #updating = false;
  readonly #win: Window | null;

  constructor(
    private readonly ctx: EditorContext,
    parent: HTMLElement,
    private readonly hooks: SourceHooks,
    o: { softWrap: boolean; spellcheck: boolean; lang?: string },
  ) {
    const canonical = ctx.doc;
    const ro = ctx.readOnly();
    this.#lang = o.lang;
    const problems = cmProblems(ctx.problems);
    const changeMarks = cmChangeMarks(ctx.changeMarks);
    this.#problems = problems.field;
    const keys: KeyBinding[] = [
      { key: 'Mod-z', run: () => ctx.undo(), preventDefault: true },
      { key: 'Mod-y', run: () => ctx.redo(), preventDefault: true },
      { key: 'Mod-Shift-z', run: () => ctx.redo(), preventDefault: true },
      { key: 'Mod-f', run: () => (hooks.openFind(false), true), preventDefault: true },
      { key: 'Mod-h', run: () => (hooks.openFind(true), true), preventDefault: true },
      // Problems (FR-CHECK-06): next / previous with the card, the card of the problem at the cursor, close it.
      { key: 'F8', run: () => ctx.problemKey('next') },
      { key: 'Shift-F8', run: () => ctx.problemKey('previous') },
      { key: 'Mod-.', run: () => ctx.problemKey('open'), preventDefault: true },
      { key: 'Escape', run: () => ctx.problemKey('close') || hooks.escapeToolbar() },
      { key: 'Alt-F10', run: () => hooks.focusToolbar(), preventDefault: true },
    ];
    const extensions: Extension[] = [
      lineNumbers(),
      changeMarks,
      highlightActiveLine(),
      highlightActiveLineGutter(),
      drawSelection(),
      keymap.of([...keys, ...sourceDefaultKeymap]),
      markdown({ base: markdownLanguage, codeLanguages: languages, addKeymap: true, extensions: [fencedCodeStyle] }),
      syntaxHighlighting(sourceHighlight),
      codeSpellcheckOff,
      search({ top: true }),
      problems.extension,
      theme,
      this.#wrap.of(o.softWrap ? EditorView.lineWrapping : []),
      this.#editable.of([EditorState.readOnly.of(ro), EditorView.editable.of(!ro)]),
      this.#attrs.of(this.#contentAttributes(o.spellcheck)),
      EditorView.domEventHandlers({
        focus: () => (hooks.onFocusChange(true), false),
        blur: () => (hooks.onFocusChange(false), false),
        beforeinput: (e) => {
          if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
            e.preventDefault();
            if (e.inputType === 'historyUndo') ctx.undo();
            else ctx.redo();
            return true;
          }
          return false;
        },
      }),
    ];
    this.view = new EditorView({
      parent,
      state: EditorState.create({ doc: canonical.text, selection: EditorSelection.single(canonical.selection.anchor, canonical.selection.head), extensions }),
      dispatchTransactions: (trs) => this.#dispatch(trs),
    });
    this.#win = parent.ownerDocument.defaultView;
    this.#win?.addEventListener('selectionchange', this.#holdSelectionChange, true);
  }

  /**
   * A `selectionchange` fired while the view draws its selection is not delivered. Browsers fire it as a task, after
   * the update; happy-dom (tests) fires it synchronously between collapsing and extending a range selection, and
   * CodeMirror would read that half-drawn selection and call `update` inside its own update (which throws).
   */
  readonly #holdSelectionChange = (e: Event): void => {
    if (this.#updating) e.stopImmediatePropagation();
  };

  #update(view: EditorView, tr: Transaction): void {
    this.#updating = true;
    try {
      view.update([tr]);
    } finally {
      this.#updating = false;
    }
  }

  #dispatch(trs: readonly Transaction[]): void {
    const view = this.view;
    this.#busy = true;
    try {
      this.#apply(view, trs);
    } finally {
      this.#busy = false;
    }
    if (this.#queued.length) {
      const effects = this.#queued;
      this.#queued = [];
      view.dispatch({ effects });
    }
    this.hooks.onUpdate();
  }

  #apply(view: EditorView, trs: readonly Transaction[]): void {
    for (const tr of trs) {
      if (tr.annotation(MIRROR)) {
        this.#update(view, tr);
        continue;
      }
      if (tr.docChanged) {
        const spec: TransactionSpec = { changes: tr.changes };
        const ue = tr.annotation(Transaction.userEvent);
        if (ue) spec.userEvent = ue;
        if (tr.selection) spec.selection = tr.selection;
        this.#local = true;
        try {
          this.ctx.doc.dispatch(spec);
        } finally {
          this.#local = false;
        }
      } else if (tr.selection) {
        const m = tr.selection.main;
        this.ctx.doc.setSelection(m.anchor, m.head);
      }
      this.#update(view, tr);
    }
  }

  /** In the middle of its own dispatch (a canonical change from this view is being delivered). */
  get busy(): boolean {
    return this.#busy;
  }

  /** Rebuilds the change marks gutter from the store (FR-AI-27, D-36). */
  refreshChangeMarks(): void {
    this.problemEffects([cmChangeMarksEffect()]);
  }

  /** Dispatches problem effects now, or right after the view's current dispatch. */
  problemEffects(effects: readonly StateEffect<unknown>[]): void {
    if (this.#busy) this.#queued.push(...effects);
    else this.view.dispatch({ effects: [...effects] });
  }

  /** Is a canonical change coming from this view (so it must not be mirrored back)? */
  get local(): boolean {
    return this.#local;
  }

  /** Mirrors a canonical change (undo/redo, WYSIWYG edits, reloads) into the view. */
  mirror(edits: readonly TextEdit[], o: { selection?: boolean; scroll?: boolean } = {}): void {
    const canonical = this.ctx.doc;
    const spec: TransactionSpec = { changes: toChangeSpec(edits), annotations: [MIRROR.of(true), Transaction.addToHistory.of(false)] };
    if (o.selection) spec.selection = EditorSelection.single(canonical.selection.anchor, canonical.selection.head);
    if (o.scroll) spec.scrollIntoView = true;
    this.view.dispatch(spec);
    this.hooks.onUpdate();
  }

  /** Brings the view to the canonical text (switching back to Source after WYSIWYG edits); `true` when it changed. */
  resync(): boolean {
    const text = this.ctx.doc.text;
    const cur = this.view.state.doc.toString();
    if (cur === text) return false;
    let start = 0;
    const max = Math.min(cur.length, text.length);
    while (start < max && cur.charCodeAt(start) === text.charCodeAt(start)) start++;
    let eo = cur.length;
    let en = text.length;
    while (eo > start && en > start && cur.charCodeAt(eo - 1) === text.charCodeAt(en - 1)) {
      eo--;
      en--;
    }
    this.view.dispatch({ changes: { from: start, to: eo, insert: text.slice(start, en) }, annotations: [MIRROR.of(true)] });
    return true;
  }

  setSelection(anchor: number, head: number, scroll = false): void {
    const len = this.view.state.doc.length;
    const clamp = (n: number) => Math.max(0, Math.min(len, n));
    this.view.dispatch({ selection: EditorSelection.single(clamp(anchor), clamp(head)), scrollIntoView: scroll, annotations: MIRROR.of(true) });
    this.ctx.doc.setSelection(clamp(anchor), clamp(head));
  }

  setSoftWrap(on: boolean): void {
    this.view.dispatch({ effects: this.#wrap.reconfigure(on ? EditorView.lineWrapping : []) });
  }

  setReadOnly(ro: boolean): void {
    this.view.dispatch({ effects: this.#editable.reconfigure([EditorState.readOnly.of(ro), EditorView.editable.of(!ro)]) });
  }

  #contentAttributes(spellcheck: boolean): Extension {
    return EditorView.contentAttributes.of({
      'aria-label': 'Markdown source',
      spellcheck: spellcheck ? 'true' : 'false',
      ...(this.#lang ? { lang: this.#lang } : {}),
    });
  }

  /** The browser's spellchecker on the source text (live). */
  setSpellcheck(on: boolean): void {
    this.view.dispatch({ effects: this.#attrs.reconfigure(this.#contentAttributes(on)) });
  }

  // ---------------------------------------------------------------------------------------------- problems

  /** Store version the problem decorations reflect. */
  problemsVersion(): number {
    return this.view.state.field(this.#problems).version;
  }

  problemsActive(): string | null {
    return this.view.state.field(this.#problems).active;
  }

  /** Ids of the problems the view shows, in document order (tests). */
  problemIds(): string[] {
    return cmProblemIds(this.view, this.#problems);
  }

  /** Selects `[from, to)` and scrolls it into view, centered when it is off screen (problem navigation). */
  selectRange(from: number, to: number): void {
    const len = this.view.state.doc.length;
    const a = Math.max(0, Math.min(len, from));
    const b = Math.max(0, Math.min(len, to));
    let y: 'nearest' | 'center' = 'center';
    try {
      const block = this.view.lineBlockAt(a);
      const top = this.view.scrollDOM.scrollTop;
      const height = this.view.scrollDOM.clientHeight;
      if (height > 0 && block.top >= top + 24 && block.bottom <= top + height - 24) y = 'nearest';
    } catch {
      /* no layout */
    }
    this.view.dispatch({ selection: EditorSelection.single(a, b), effects: EditorView.scrollIntoView(a, { y, yMargin: 24 }), annotations: MIRROR.of(true) });
    this.ctx.doc.setSelection(a, b);
    this.hooks.onUpdate();
  }

  /** Offset of the first line at the top of the viewport. */
  topVisibleOffset(): number {
    const v = this.view;
    const block = v.lineBlockAtHeight(Math.max(0, v.scrollDOM.getBoundingClientRect().top - v.documentTop));
    return block.from;
  }

  scrollToOffset(offset: number, align: 'start' | 'center' = 'start'): void {
    const pos = Math.max(0, Math.min(this.view.state.doc.length, offset));
    this.view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: align, yMargin: 8 }) });
  }

  // ---------------------------------------------------------------------------------------------- find

  setQuery(q: string, o: { caseSensitive: boolean; regexp: boolean; replace?: string }): void {
    this.view.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: q, caseSensitive: o.caseSensitive, regexp: o.regexp, replace: o.replace ?? '' })),
    });
  }

  matches(): { count: number; current: number } {
    const query = getSearchQuery(this.view.state);
    if (!query.valid || !query.search) return { count: 0, current: 0 };
    const cursor = query.getCursor(this.view.state) as Iterator<{ from: number; to: number }>;
    const sel = this.view.state.selection.main;
    let count = 0;
    let current = 0;
    for (let r = cursor.next(); !r.done && count < 10_000; r = cursor.next()) {
      count++;
      if (r.value.from === sel.from && r.value.to === sel.to) current = count;
    }
    return { count, current };
  }

  findNext(): void {
    findNext(this.view);
  }

  findPrevious(): void {
    findPrevious(this.view);
  }

  replace(replacement: string): void {
    const q = getSearchQuery(this.view.state);
    this.setQuery(q.search, { caseSensitive: q.caseSensitive, regexp: q.regexp, replace: replacement });
    replaceNext(this.view);
  }

  replaceAll(replacement: string): void {
    const q = getSearchQuery(this.view.state);
    this.setQuery(q.search, { caseSensitive: q.caseSensitive, regexp: q.regexp, replace: replacement });
    replaceAll(this.view);
  }

  focus(): void {
    this.view.focus();
  }

  destroy(): void {
    this.#win?.removeEventListener('selectionchange', this.#holdSelectionChange, true);
    this.view.destroy();
  }
}
