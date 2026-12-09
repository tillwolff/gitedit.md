import { Emitter, ValueStore, type EventSource, type Observable, type RelPath } from '@gitedit/platform';
import { extractHeadings, parse } from '@gitedit/markdown';
import { BRIDGE_META, NODE, formatBlock, formatDocument, type CanonicalChange, type CanonicalDocument, type RepoStyle } from '@gitedit/md-bridge';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { NodeSelection, Selection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import {
  SearchQuery,
  findNext as pmFindNext,
  findPrev as pmFindPrev,
  getSearchState,
  replaceAll as pmReplaceAll,
  replaceNext as pmReplaceNext,
  setSearchState,
  type SearchResult,
} from 'prosemirror-search';
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  moveTableColumn,
  moveTableRow,
  selectedRect,
  TableMap,
} from 'prosemirror-tables';
import type { EditorView } from 'prosemirror-view';
import type {
  EditorChangeMark,
  EditorCommand,
  EditorController,
  EditorEvent,
  EditorMode,
  EditorOptions,
  EditorPosition,
  EditorSelectionAction,
  EditorViewState,
  FindController,
  FindState,
  ProblemsController,
  SlashItem,
  SlashItemId,
  TableOp,
} from '../types';
import { filterSlashItems } from '../slash-items';
import { Chrome } from './chrome';
import {
  activeMarks,
  blockFor,
  blockTypeAt,
  deleteTopLevel,
  findBlock,
  insertBlocks,
  moveTopLevel,
  setBlockType,
  setCodeLanguage,
  setLink,
  toggleMark,
} from './commands';
import { resolveRelative, type EditorContext, type ImageRegistration } from './context';
import { h } from './dom';
import { OPEN_LANGUAGE_PICKER } from './inputrules';
import { liftListItem, sinkListItem } from './lists';
import { RawBlockView } from './nodeviews';
import { ProblemStore } from './problems';
import { ChangeMarkStore } from './change-marks';
import { ProblemsImpl } from './problems-controller';
import { getSlash, moveSlashIndex, slashMeta, type SlashState } from './slash';
import { Source } from './source';
import { ensureStyles } from './styles';
import { Wysiwyg } from './wysiwyg';

const NO_MARKS = { bold: false, italic: false, strike: false, code: false, link: false } as const;

/** Builds one transaction from commands run in sequence (each sees the previous result). */
function sequence(state: EditorState, cmds: readonly Command[]): Transaction | null {
  let s = state;
  const tr = state.tr;
  let any = false;
  for (const cmd of cmds) {
    let out: Transaction | null = null;
    if (!cmd(s, (t) => (out = t))) continue;
    if (!out) continue;
    const t: Transaction = out;
    for (const step of t.steps) tr.step(step);
    // `t` ran on the state these steps produce, so its selection already addresses `tr.doc`.
    if (t.selectionSet) tr.setSelection(Selection.fromJSON(tr.doc, t.selection.toJSON()));
    for (const key of ['uiEvent'] as const) if (t.getMeta(key) !== undefined) tr.setMeta(key, t.getMeta(key));
    s = s.apply(t);
    any = true;
  }
  return any ? tr.scrollIntoView() : null;
}

class Controller implements EditorController {
  readonly #doc: CanonicalDocument;
  readonly #opts: EditorOptions;
  readonly #root: HTMLElement;
  readonly #scroller: HTMLElement;
  readonly #article: HTMLElement;
  readonly #sourcePane: HTMLElement;
  readonly #layer: HTMLElement;
  readonly #live: HTMLElement;
  readonly #ctx: EditorContext;
  readonly #chrome: Chrome | null;
  readonly #state: ValueStore<EditorViewState>;
  readonly #events = new Emitter<EditorEvent>();
  readonly #find: FindImpl;
  readonly #problemStore = new ProblemStore();
  readonly #changeMarks = new ChangeMarkStore();
  /**
   * The list the app sent last, compared with the store in a microtask. It refers to the session's latest text, which
   * the document has reached by then: the session sends the marks of a change it applies (outside changes, AI edits,
   * fixes) before this editor takes the change, and those of the editor's own changes after.
   */
  #marksIncoming: readonly EditorChangeMark[] | null = null;
  #marksQueued = false;
  /**
   * Views whose change marks wait for a rebuild from the store (a hidden view rebuilds when it is shown). WYSIWYG:
   * `list` (marks added or removed) or `touch` (an edit touched a mark: rebuilt only if blocks changed around it).
   */
  readonly #marksStale: { wys: 'list' | 'touch' | null; src: boolean } = { wys: null, src: false };
  #marksRaf = 0;
  readonly #problems: ProblemsImpl;
  readonly #unsub: (() => void)[] = [];
  #mode: EditorMode;
  #wys: Wysiwyg | null = null;
  #src: Source | null = null;
  #wysStale = false;
  #pending: CanonicalChange[] = [];
  #readOnly: boolean;
  #focused = false;
  #softWrap: boolean;
  #nativeSpellcheck: boolean;
  #destroyed = false;
  #rectRaf = 0;

  constructor(opts: EditorOptions) {
    this.#opts = opts;
    this.#doc = opts.document;
    this.#readOnly = opts.readOnly === true;
    this.#softWrap = opts.softWrap !== false;
    this.#nativeSpellcheck = opts.spellcheck ? opts.spellcheck.enabled : true;
    this.#mode = opts.mode;
    ensureStyles(opts.parent.ownerDocument);
    this.#article = h('div', { class: 'ge-ed-article' });
    this.#scroller = h('div', { class: 'ge-ed-scroller' }, this.#article);
    this.#sourcePane = h('div', { class: 'ge-ed-sourcepane', 'aria-label': 'Markdown source', role: 'region' });
    this.#layer = h('div', { class: 'ge-ed-layer' });
    this.#live = h('div', { class: 'ge-ed-sr', 'aria-live': 'polite', role: 'status' });
    this.#root = h('div', { class: 'ge-editor', 'data-mode': opts.mode }, this.#scroller, this.#sourcePane, this.#layer, this.#live);
    opts.parent.append(this.#root);
    if (opts.style !== this.#doc.style) this.#doc.setStyle(opts.style);

    const host = opts.host;
    this.#ctx = {
      doc: this.#doc,
      host,
      path: opts.path,
      root: this.#root,
      layer: this.#layer,
      chrome: opts.chrome !== false,
      readOnly: () => this.#readOnly,
      emit: (e) => this.#events.emit(e),
      announce: (m) => this.#announce(m),
      openLanguagePicker: (view, pos, anchor) => {
        const node = view.state.doc.nodeAt(pos);
        this.#events.emit({
          type: 'language-picker-request',
          blockId: String(node?.attrs['blockId'] ?? ''),
          current: node ? String(node.attrs['info'] ?? '') || null : null,
        });
        this.#chrome?.openLanguagePicker(view, pos, anchor);
      },
      openMathPopover: (view, pos) => this.#chrome?.openMathPopover(view, pos),
      openAltText: (view, pos) => this.#chrome?.openAltText(view, pos),
      imageUrl: (src) => {
        const rel = resolveRelative(opts.path, src);
        if (rel !== null) return host.assetUrl(rel);
        // Images from the web never come through here: the image node view gates them (Q-28, `remoteImageUrl`).
        return /^data:image\//i.test(src) ? src : '';
      },
      images: new Set(),
      maths: new Set(),
      remote: { loaded: new Set(), loadedAll: false, placeLoadAll: () => this.#placeLoadAll() },
      copyText: (text) => {
        if (host.copyText) void host.copyText(text);
        else void navigator.clipboard?.writeText(text).catch(() => undefined);
        this.#announce('Copied');
      },
      undo: () => this.#history('undo'),
      redo: () => this.#history('redo'),
      problems: this.#problemStore,
      changeMarks: this.#changeMarks,
      problemKey: (kind) => this.#problems.key(kind),
    };
    this.#state = new ValueStore<EditorViewState>(this.#computeState());
    this.#find = new FindImpl(this);
    this.#chrome = this.#ctx.chrome ? new Chrome(this.#chromeHost()) : null;
    this.#problems = new ProblemsImpl({
      doc: this.#doc,
      ctx: this.#ctx,
      store: this.#problemStore,
      mode: () => this.#mode,
      wys: () => (this.#mode === 'wysiwyg' && !this.#wysStale ? this.#wys : null),
      src: () => this.#src,
      scroller: () => (this.#mode === 'source' ? (this.#src?.view.scrollDOM ?? null) : this.#scroller),
      readOnly: () => this.#readOnly,
      emit: (e) => this.#events.emit(e),
      announce: (m) => this.#announce(m),
      focus: () => this.focus(),
      scrollToOffset: (offset, align) => this.scrollToOffset(offset, { align }),
      suppressToolbar: () => this.#chrome?.suppressToolbar(),
    });
    this.#unsub.push(this.#doc.changes.subscribe((c) => this.#onCanonical(c)));
    this.#showMode(opts.mode);
    if (opts.position) this.setPosition(opts.position);
  }

  // ---------------------------------------------------------------------------------------------- public API

  get state(): Observable<EditorViewState> {
    return this.#state;
  }
  get events(): EventSource<EditorEvent> {
    return this.#events;
  }
  get find(): FindController {
    return this.#find;
  }
  get problems(): ProblemsController {
    return this.#problems;
  }
  get document(): CanonicalDocument {
    return this.#doc;
  }
  get mode(): EditorMode {
    return this.#mode;
  }

  /** The active WYSIWYG view (tests, harness). */
  get pmView(): EditorView | null {
    return this.#wys?.view ?? null;
  }
  get cmView(): Source['view'] | null {
    return this.#src?.view ?? null;
  }

  setMode(mode: EditorMode): void {
    if (mode === this.#mode || this.#destroyed) return;
    const focused = this.#root.contains(document.activeElement);
    const pos = this.position();
    this.#chrome?.closePopovers();
    this.#problems.closeCard();
    this.#mode = mode;
    this.#showMode(mode);
    if (pos.selection) this.#setSelection(pos.selection.anchor, pos.selection.head, false);
    if (pos.topOffset !== undefined) this.scrollToOffset(pos.topOffset);
    if (focused) this.focus();
    if (this.#find.get().open) this.#find.refresh(true);
    this.#announce(mode === 'source' ? 'Markdown source' : 'Visual editor');
    this.#events.emit({ type: 'mode-change', mode });
    this.#publish();
  }

  exec(command: EditorCommand): boolean {
    if (this.#destroyed) return false;
    switch (command.type) {
      case 'undo':
        return this.#history('undo');
      case 'redo':
        return this.#history('redo');
      case 'formatPage':
        return this.#formatPage();
      case 'insertText':
        return this.#insertText(command.text);
      case 'insertMarkdown':
        return this.#insertMarkdown(command.markdown);
      case 'selectAll':
        if (this.#mode === 'source' && this.#src) {
          this.#src.setSelection(0, this.#doc.text.length);
          return true;
        }
        break;
      case 'pastePlain':
        void navigator.clipboard
          ?.readText()
          .then((t) => this.#insertText(t))
          .catch(() => undefined);
        return true;
      default:
        break;
    }
    if (this.#readOnly) return false;
    if (this.#mode !== 'wysiwyg' || !this.#wys) return false;
    const view = this.#wys.view;
    const run = (cmd: Command) => {
      const ok = cmd(view.state, (tr) => view.dispatch(tr), view);
      return ok;
    };
    switch (command.type) {
      case 'toggleMark':
        return run(toggleMark(command.mark));
      case 'setLink':
        return run(setLink(command.href, command.text));
      case 'setBlockType':
        return run(setBlockType(command.blockType));
      case 'insertBlock':
        return this.#insertBlock(command.item, command.afterBlockId, command.template);
      case 'moveBlock': {
        const index = this.#topIndexOf(command.blockId);
        return index >= 0 && run(moveTopLevel(index, command.toIndex));
      }
      case 'deleteBlock': {
        const index = this.#topIndexOf(command.blockId);
        return index >= 0 && run(deleteTopLevel(index));
      }
      case 'setCodeLanguage': {
        const pos = this.#posOf(command.blockId);
        return pos >= 0 && run(setCodeLanguage(pos, command.language));
      }
      case 'editRawBlock': {
        const pos = this.#posOf(command.blockId);
        const nv = pos >= 0 ? this.#wys.nodeViewAt(pos) : undefined;
        if (nv instanceof RawBlockView) {
          nv.edit();
          return true;
        }
        return false;
      }
      case 'table':
        return this.#table(command.op);
      case 'indent':
        return run(sinkListItem);
      case 'outdent':
        return run(liftListItem);
      case 'slash':
        return this.#slashCommand(command.op, command.query);
    }
    return false;
  }

  focus(): void {
    if (this.#mode === 'source') this.#src?.focus();
    else this.#wys?.view.focus();
  }

  topVisibleOffset(): number {
    if (this.#mode === 'source') return this.#src?.topVisibleOffset() ?? 0;
    const wys = this.#wys;
    if (!wys) return 0;
    const view = wys.view;
    const sr = this.#scroller.getBoundingClientRect();
    const ar = view.dom.getBoundingClientRect();
    // At the very top the page starts above its first line (the front matter): offset 0, so other modes open at the top.
    if (sr.height === 0 || this.#scroller.scrollTop <= 0) return 0;
    for (const dy of [4, 16, 40, 80]) {
      const at = view.posAtCoords({ left: ar.left + Math.min(40, ar.width / 2), top: sr.top + dy });
      if (at) {
        const top = view.state.doc.resolve(at.pos);
        // Anchor on the block start when its top is visible, else on the exact line.
        const p = top.depth > 0 ? top.before(1) : at.pos;
        const dom = view.nodeDOM(p) as HTMLElement | null;
        const blockTop = dom?.getBoundingClientRect?.().top;
        const anchor = blockTop !== undefined && blockTop >= sr.top - 2 ? p + 1 : at.pos;
        return wys.offsetAt(anchor);
      }
    }
    return 0;
  }

  scrollToOffset(offset: number, o: { align?: 'start' | 'center' } = {}): void {
    const align = o.align ?? 'start';
    // The page top is the scroller's top, with the article's padding and the whole front matter in view.
    if (offset <= 0 && align === 'start') {
      const scroller = this.#mode === 'source' ? this.#src?.view.scrollDOM : this.#scroller;
      if (scroller) scroller.scrollTop = 0;
      return;
    }
    if (this.#mode === 'source') {
      this.#src?.scrollToOffset(offset, align);
      return;
    }
    const wys = this.#wys;
    if (!wys) return;
    const view = wys.view;
    const pos = Math.max(0, Math.min(view.state.doc.content.size, wys.posAt(offset)));
    let top: number | null = null;
    try {
      top = view.coordsAtPos(pos).top;
    } catch {
      const $p = view.state.doc.resolve(pos);
      const dom = $p.depth > 0 ? (view.nodeDOM($p.before(1)) as HTMLElement | null) : null;
      top = dom?.getBoundingClientRect?.().top ?? null;
    }
    if (top === null) return;
    const sr = this.#scroller.getBoundingClientRect();
    const delta = align === 'center' ? top - sr.top - sr.height / 2 : top - sr.top - 8;
    this.#scroller.scrollTop += delta;
  }

  scrollToHeading(anchor: string): void {
    // As Read mode finds it (render/dom/anchors.ts): percent-decoded (`#%C3%BCber-uns`, copied from an address bar),
    // the exact slug first, else one that differs in letter case only, as GitHub does.
    let id = anchor.replace(/^#/, '');
    try {
      id = decodeURIComponent(id);
    } catch {
      /* keep as written */
    }
    id = id.replace(/^user-content-/, '');
    // Every heading in source order, those in quotes, list items, alerts and footnote definitions too: the slugs Read,
    // the outline, quick open and the link checker give them (FR-MD-02, FR-MD-07, FR-MD-10).
    const headings = extractHeadings(parse(this.#doc.text));
    const hit = headings.find((x) => x.slug === id) ?? headings.find((x) => x.slug.toLowerCase() === id.toLowerCase());
    if (!hit) return;
    this.#setSelection(hit.range.from, hit.range.from, false);
    this.scrollToOffset(hit.range.from);
  }

  position(): EditorPosition {
    const s = this.#doc.selection;
    return { selection: { anchor: s.anchor, head: s.head }, topOffset: this.topVisibleOffset() };
  }

  syncProjection(): void {
    if (this.#destroyed || !this.#wys) return;
    if (this.#mode === 'wysiwyg' && !this.#wysStale) this.#wys.syncFromCanonical();
    else this.#wysStale = true;
  }

  setPosition(position: EditorPosition): void {
    if (position.selection) this.#setSelection(position.selection.anchor, position.selection.head, position.topOffset === undefined);
    if (position.topOffset !== undefined) this.scrollToOffset(position.topOffset);
  }

  replaceText(text: string, o: { userEvent?: string } = {}): void {
    const old = this.#doc.text;
    if (old === text) return;
    let start = 0;
    const max = Math.min(old.length, text.length);
    while (start < max && old.charCodeAt(start) === text.charCodeAt(start)) start++;
    let eo = old.length;
    let en = text.length;
    while (eo > start && en > start && old.charCodeAt(eo - 1) === text.charCodeAt(en - 1)) {
      eo--;
      en--;
    }
    this.#doc.apply([{ from: start, to: eo, insert: text.slice(start, en) }], { userEvent: o.userEvent ?? 'external-reload' });
  }

  setReadOnly(readOnly: boolean): void {
    this.#readOnly = readOnly;
    this.#wys?.setReadOnly(readOnly);
    this.#src?.setReadOnly(readOnly);
    this.#problems.refresh();
    this.#publish();
  }

  setNativeSpellcheck(on: boolean): void {
    if (on === this.#nativeSpellcheck || this.#destroyed) return;
    this.#nativeSpellcheck = on;
    this.#wys?.setSpellcheck(on);
    this.#src?.setSpellcheck(on);
  }

  setStyle(style: RepoStyle): void {
    this.#doc.setStyle(style);
  }

  setSoftWrap(on: boolean): void {
    this.#softWrap = on;
    this.#src?.setSoftWrap(on);
  }

  #loadAllQueued = false;

  /** "Load all images on this page" on the first waiting remote image, when more than one waits (Q-28). */
  #placeLoadAll(): void {
    if (this.#loadAllQueued) return;
    this.#loadAllQueued = true;
    queueMicrotask(() => {
      this.#loadAllQueued = false;
      if (this.#destroyed) return;
      const waiting: { image: ImageRegistration; pos: number }[] = [];
      for (const image of this.#ctx.images) {
        const pos = image.waitingAt();
        if (pos !== null) waiting.push({ image, pos });
        else image.showLoadAll(false);
      }
      waiting.sort((a, b) => a.pos - b.pos);
      waiting.forEach((w, i) => w.image.showLoadAll(i === 0 && waiting.length > 1));
    });
  }

  setChangeMarks(marks: readonly EditorChangeMark[]): void {
    if (this.#destroyed) return;
    // The app sends marks from inside a change (the session maps them synchronously, before or after this editor takes
    // the change): the list is compared with the store once the change has moved the store too. Marks that only moved
    // with the text compare equal and cost nothing; the views mapped their bars already (D-36).
    this.#marksIncoming = marks;
    if (this.#marksQueued) return;
    this.#marksQueued = true;
    queueMicrotask(() => {
      this.#marksQueued = false;
      const next = this.#marksIncoming;
      this.#marksIncoming = null;
      if (!this.#destroyed && next && this.#changeMarks.set(next)) this.#marksChanged('list');
    });
  }

  /** The marks changed in a way the views may not map: the shown view rebuilds them at the next frame (at most once). */
  #marksChanged(why: 'list' | 'touch'): void {
    if (why === 'list' || !this.#marksStale.wys) this.#marksStale.wys = why;
    this.#marksStale.src = true;
    if (!this.#marksRaf) this.#marksRaf = requestAnimationFrame(() => this.#rebuildMarks());
  }

  #rebuildMarks(): void {
    this.#marksRaf = 0;
    if (this.#destroyed) return;
    if (this.#mode === 'wysiwyg' && this.#wys && !this.#wysStale) this.#refreshWysMarks(this.#wys);
    if (this.#mode === 'source' && this.#src && this.#marksStale.src) {
      this.#marksStale.src = false;
      this.#src.refreshChangeMarks();
    }
  }

  #refreshWysMarks(wys: Wysiwyg): void {
    const why = this.#marksStale.wys;
    this.#marksStale.wys = null;
    if (why) wys.refreshChangeMarks(why === 'touch');
  }

  setSelectionActions(actions: readonly EditorSelectionAction[]): void {
    this.#chrome?.setSelectionActions(actions);
  }

  refreshImages(paths?: readonly RelPath[]): void {
    const only = paths ? new Set(paths) : null;
    for (const image of this.#ctx.images) if (!only || (image.assetPath !== null && only.has(image.assetPath))) image.refresh();
  }

  refreshMath(): void {
    for (const math of this.#ctx.maths) math.refresh();
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    if (this.#rectRaf) cancelAnimationFrame(this.#rectRaf);
    if (this.#marksRaf) cancelAnimationFrame(this.#marksRaf);
    for (const u of this.#unsub) u();
    this.#problems.destroy();
    this.#chrome?.destroy();
    this.#wys?.destroy();
    this.#src?.destroy();
    this.#root.remove();
    this.#events.dispose();
  }

  // ---------------------------------------------------------------------------------------------- modes

  #showMode(mode: EditorMode): void {
    this.#root.dataset['mode'] = mode;
    if (mode === 'source') {
      this.#scroller.hidden = true;
      this.#sourcePane.hidden = false;
      if (!this.#src) {
        this.#src = new Source(this.#ctx, this.#sourcePane, this.#sourceHooks(), this.#viewOpts());
        this.#marksStale.src = false;
      } else {
        const resynced = this.#src.resync();
        if (resynced) this.#problems.onSourceResync();
        if (resynced || this.#marksStale.src) {
          this.#marksStale.src = false;
          this.#src.refreshChangeMarks();
        }
      }
    } else {
      this.#sourcePane.hidden = true;
      this.#scroller.hidden = false;
      if (!this.#wys) {
        this.#wys = new Wysiwyg(this.#ctx, this.#article, this.#wysHooks(), { ...this.#viewOpts(), label: this.#opts.label ?? 'Page editor' });
        this.#wysStale = false;
        this.#marksStale.wys = null;
      } else {
        if (this.#wysStale || this.#wys.view.state.doc !== this.#doc.projection.doc) {
          this.#wysStale = false;
          this.#wys.syncFromCanonical({ selection: true });
        }
        this.#refreshWysMarks(this.#wys);
      }
    }
    this.#problems.onShow();
    this.#chrome?.onModeChange();
    this.#chrome?.layoutNow();
  }

  #viewOpts(): { softWrap: boolean; spellcheck: boolean; lang?: string } {
    const sc = this.#opts.spellcheck;
    const lang = sc?.languages?.[0];
    return { softWrap: this.#softWrap, spellcheck: this.#nativeSpellcheck, ...(lang ? { lang } : {}) };
  }

  #setSelection(anchor: number, head: number, scroll: boolean): void {
    const len = this.#doc.text.length;
    const a = Math.max(0, Math.min(len, anchor));
    const hd = Math.max(0, Math.min(len, head));
    if (this.#mode === 'source' && this.#src) this.#src.setSelection(a, hd, scroll);
    else if (this.#wys) {
      this.#doc.setSelection(a, hd);
      this.#wys.setSelectionOffsets(a, hd, scroll);
    } else this.#doc.setSelection(a, hd);
    this.#publish();
  }

  #history(kind: 'undo' | 'redo'): boolean {
    if (this.#readOnly) return false;
    const ok = kind === 'undo' ? this.#doc.undo() : this.#doc.redo();
    if (ok) this.#announce(kind === 'undo' ? 'Undone' : 'Redone');
    return ok;
  }

  /** Every canonical change (from either view, undo/redo, the app's edits). */
  #onCanonical(c: CanonicalChange): void {
    // Problems map at once: a corrective projection adopted later in this WYSIWYG dispatch is decorated from them.
    this.#problems.onChange(c.edits);
    // So do the change marks (a projection adopted now is decorated from the store). Only an edit that touches a mark
    // or takes one away rebuilds the bars; the app's next list says the same and compares equal.
    const why = this.#changeMarks.map(c.edits);
    if (why) this.#marksChanged(why);
    if (this.#wys?.printing) {
      this.#pending.push(c);
      return;
    }
    this.#emitChange(c);
    const viaHistory = c.origin === 'undo' || c.origin === 'redo';
    if (this.#src && !this.#src.local)
      this.#src.mirror(c.edits, { selection: viaHistory || this.#mode !== 'source', scroll: viaHistory && this.#mode === 'source' });
    if (this.#wys) {
      if (this.#mode === 'wysiwyg') this.#wys.syncFromCanonical({ selection: viaHistory || c.origin === 'text', scroll: viaHistory });
      else this.#wysStale = true;
    }
    if (this.#find.get().open) this.#find.refresh(false);
    this.#problems.flush();
    this.#publish();
  }

  #emitChange(c: CanonicalChange): void {
    const s = this.#doc.selection;
    this.#events.emit({ type: 'change', edits: c.edits, text: c.text, selection: { anchor: s.anchor, head: s.head }, origin: c.origin });
  }

  #flushPending(): void {
    if (!this.#pending.length) return;
    const pending = this.#pending;
    this.#pending = [];
    for (const c of pending) {
      this.#emitChange(c);
      // WYSIWYG edits reach a (hidden) Source view too, so switching back needs no resync.
      if (this.#src) this.#src.mirror(c.edits);
    }
    if (this.#find.get().open) this.#find.refresh(false);
    this.#problems.flush();
  }

  #wysHooks(): ConstructorParameters<typeof Wysiwyg>[2] {
    return {
      onUpdate: (prev, tr) => {
        const view = this.#wys?.view;
        if (!view) return;
        if (!view.state.selection.eq(prev.selection)) this.#chrome?.onSelectionChange();
        if (tr.getMeta(OPEN_LANGUAGE_PICKER) === true) this.#openPickerAtSelection();
        this.#publish();
        this.#chrome?.update();
      },
      flushChanges: () => this.#flushPending(),
      onSlashKey: (s, key) => this.#onSlashKey(s, key),
      openLinkPicker: () => this.#chrome?.openLinkPicker() ?? this.#events.emit({ type: 'link-picker-request', initialQuery: '' }),
      openFind: (replace) => this.#find.open({ replace }),
      focusToolbar: () => this.#chrome?.focusToolbar(),
      insertAsset: (item) => void this.#insertAsync(item),
      onFocusChange: (f) => {
        this.#focused = f;
        this.#publish();
        this.#chrome?.update();
      },
      onPointerMove: (e) => this.#chrome?.onPointerMove(e),
      onCorrection: (ids) => this.#events.emit({ type: 'correction', blocks: ids }),
      shown: () => this.#mode === 'wysiwyg' && !this.#wysStale && !this.#destroyed,
      onError: (err) => {
        console.error('[gitedit editor]', err);
        this.#events.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      },
    };
  }

  #sourceHooks(): ConstructorParameters<typeof Source>[2] {
    return {
      onUpdate: () => {
        this.#publish();
        this.#chrome?.update();
      },
      openFind: (replace) => this.#find.open({ replace }),
      onFocusChange: (f) => {
        this.#focused = f;
        this.#publish();
        this.#chrome?.update();
      },
      // The selection toolbar's app actions (Agent, FR-AI-32): Alt-F10 focuses it, Esc hides it.
      focusToolbar: () => {
        if (!this.#chrome) return false;
        this.#chrome.focusToolbar();
        return true;
      },
      escapeToolbar: () => this.#chrome?.escapeSourceToolbar() ?? false,
    };
  }

  #chromeHost(): ConstructorParameters<typeof Chrome>[0] {
    return {
      ctx: this.#ctx,
      mode: () => this.#mode,
      view: () => (this.#mode === 'wysiwyg' ? (this.#wys?.view ?? null) : null),
      sourceView: () => (this.#mode === 'source' ? (this.#src?.view ?? null) : null),
      exec: (c) => this.exec(c),
      find: this.#find,
      chooseSlash: (item) => this.#chooseSlash(item),
      closeSlash: () => this.#slashCommand('close'),
      setSlashIndex: (i) => {
        const view = this.#wys?.view;
        const slash = view ? getSlash(view.state) : null;
        if (view && slash && slash.index !== i) view.dispatch(slashMeta(view.state.tr, { index: i }));
      },
      slashItems: () => this.#slashItems(),
    };
  }

  // ---------------------------------------------------------------------------------------------- state

  #computeState(): EditorViewState {
    const doc = this.#doc;
    const sel = doc.selection;
    const line = doc.state.doc.lineAt(Math.min(sel.head, doc.state.doc.length));
    const view = this.#mode === 'wysiwyg' ? this.#wys?.view : null;
    const pmState = view?.state;
    const slash = pmState ? getSlash(pmState) : null;
    const items = slash ? this.#slashItems() : [];
    const prev = this.#state?.get();
    const empty = pmState ? pmState.selection.empty : sel.anchor === sel.head;
    return {
      mode: this.#mode,
      focused: this.#focused,
      cursor:
        prev && prev.cursor.line === line.number && prev.cursor.column === sel.head - line.from + 1
          ? prev.cursor
          : { line: line.number, column: sel.head - line.from + 1 },
      offsets: prev && prev.offsets.anchor === sel.anchor && prev.offsets.head === sel.head ? prev.offsets : { anchor: sel.anchor, head: sel.head },
      selection: {
        empty,
        marks: pmState ? activeMarks(pmState) : NO_MARKS,
        blockType: pmState ? blockTypeAt(pmState) : null,
        anchorRect: prev?.selection.anchorRect ?? null,
      },
      activeBlock: prev?.activeBlock ?? null,
      slashMenu: slash
        ? {
            query: slash.query,
            activeIndex: Math.min(slash.index, Math.max(0, items.length - 1)),
            items,
            anchorRect: prev?.slashMenu?.anchorRect ?? { left: 0, top: 0, bottom: 0 },
          }
        : null,
      inTable: pmState ? isInTable(pmState) : false,
      canUndo: doc.canUndo,
      canRedo: doc.canRedo,
      dirty: doc.dirty,
      readOnly: this.#readOnly,
    };
  }

  #publish(): void {
    if (this.#destroyed) return;
    const next = this.#computeState();
    const prev = this.#state.get();
    if (!sameState(prev, next)) this.#state.set(next);
    this.#problems.onPublish();
    if (!this.#ctx.chrome && !this.#rectRaf) this.#rectRaf = requestAnimationFrame(() => this.#publishRects());
  }

  /** Rects for app-rendered chrome (`chrome: false`), measured after paint. */
  #publishRects(): void {
    this.#rectRaf = 0;
    const view = this.#mode === 'wysiwyg' ? this.#wys?.view : null;
    const cur = this.#state.get();
    if (!view) return;
    let anchorRect: EditorViewState['selection']['anchorRect'] = null;
    let slashRect = cur.slashMenu?.anchorRect ?? null;
    let activeBlock: EditorViewState['activeBlock'] = null;
    try {
      const sel = view.state.selection;
      if (!sel.empty) {
        const a = view.coordsAtPos(sel.from);
        const b = view.coordsAtPos(sel.to);
        anchorRect = { left: a.left, top: a.top, right: b.right, bottom: b.bottom };
      }
      const slash = getSlash(view.state);
      if (slash) {
        const c = view.coordsAtPos(slash.from);
        slashRect = { left: c.left, top: c.top, bottom: c.bottom };
      }
      const doc = view.state.doc;
      const $p = doc.resolve(sel.from);
      if ($p.depth > 0) {
        const pos = $p.before(1);
        const dom = view.nodeDOM(pos) as HTMLElement | null;
        const r = dom?.getBoundingClientRect?.();
        if (r) activeBlock = { id: String(doc.child($p.index(0)).attrs['blockId'] ?? ''), rect: { left: r.left, top: r.top, height: r.height } };
      }
    } catch {
      /* layout not available */
    }
    this.#state.set({
      ...cur,
      selection: { ...cur.selection, anchorRect },
      activeBlock,
      slashMenu: cur.slashMenu && slashRect ? { ...cur.slashMenu, anchorRect: slashRect } : cur.slashMenu,
    });
  }

  #announce(message: string): void {
    this.#live.textContent = '';
    // A new text node after clearing makes screen readers announce repeats too.
    setTimeout(() => (this.#live.textContent = message), 30);
  }

  // ---------------------------------------------------------------------------------------------- blocks

  #topIndexOf(blockId: string): number {
    const doc = this.#wys?.view.state.doc;
    if (!doc) return -1;
    if (blockId.startsWith('#')) return Number(blockId.slice(1));
    for (let i = 0; i < doc.childCount; i++) if (doc.child(i).attrs['blockId'] === blockId) return i;
    return -1;
  }

  #posOf(blockId: string): number {
    const doc = this.#wys?.view.state.doc;
    if (!doc) return -1;
    if (blockId.startsWith('@')) return Number(blockId.slice(1));
    return findBlock(doc, blockId)?.pos ?? -1;
  }

  #insertBlock(item: SlashItemId, afterBlockId?: string, template?: string): boolean {
    const view = this.#wys?.view;
    if (!view) return false;
    if (item === 'image' || item === 'drawio') {
      void this.#insertAsync(item);
      return true;
    }
    const nodes = blockFor(view.state.schema, item, template ? { template } : {});
    if (!nodes) return false;
    let o: { afterTopLevel?: number } = {};
    if (afterBlockId) {
      const index = this.#topIndexOf(afterBlockId);
      if (index >= 0) {
        let pos = 0;
        for (let i = 0; i <= index; i++) pos += view.state.doc.child(i).nodeSize;
        o = { afterTopLevel: pos };
      }
    }
    const ok = insertBlocks(nodes, o)(view.state, (tr) => view.dispatch(tr), view);
    if (ok && item === 'code') this.#openPickerAtSelection();
    view.focus();
    return ok;
  }

  #openPickerAtSelection(): void {
    const view = this.#wys?.view;
    if (!view || !this.#chrome) return;
    const $from = view.state.selection.$from;
    let pos = -1;
    for (let d = $from.depth; d > 0; d--)
      if ($from.node(d).type.spec.code) {
        pos = $from.before(d);
        break;
      }
    if (pos < 0 && view.state.selection instanceof NodeSelection && view.state.selection.node.type.spec.code) pos = view.state.selection.from;
    if (pos < 0) return;
    const dom = view.nodeDOM(pos) as HTMLElement | null;
    const button = dom?.querySelector<HTMLElement>('.ge-ed-code__lang');
    const p = pos;
    // After the node view rendered.
    setTimeout(() => {
      if (this.#destroyed) return;
      this.#chrome?.openLanguagePicker(view, p, button ?? view.dom);
    }, 0);
  }

  async #insertAsync(item: 'image' | 'drawio'): Promise<void> {
    const host = this.#opts.host;
    try {
      if (item === 'drawio') {
        const res = await host.createDiagram?.();
        if (res) this.#insertMarkdown(res.markdown);
        return;
      }
      const files = host.pickFiles ? await host.pickFiles() : await pickWithInput(this.#root.ownerDocument);
      if (files.length && this.#wys) await this.#wys.insertFiles(files);
    } catch (err) {
      this.#events.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }

  #insertText(text: string): boolean {
    if (this.#readOnly) return false;
    if (this.#mode === 'source' && this.#src) {
      const v = this.#src.view;
      v.dispatch(v.state.replaceSelection(text.replace(/\r\n?/g, '\n')), { userEvent: 'input.paste' });
      return true;
    }
    const view = this.#wys?.view;
    if (!view) return false;
    const $from = view.state.selection.$from;
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    let tr: Transaction;
    if ($from.parent.type.spec.code || lines.length === 1) tr = view.state.tr.insertText(text.replace(/\r\n?/g, '\n'));
    else {
      const s = view.state.schema;
      const paras = lines.map((l) => s.nodes[NODE.paragraph]!.create(null, l ? s.text(l) : null));
      tr = view.state.tr.replaceSelection(new Slice(Fragment.from(paras), 1, 1));
    }
    view.dispatch(tr.scrollIntoView().setMeta('uiEvent', 'paste'));
    return true;
  }

  #insertMarkdown(markdown: string): boolean {
    if (this.#readOnly) return false;
    if (this.#mode === 'source' && this.#src) return this.#insertText(markdown);
    return this.#wys?.insertMarkdown(markdown) ?? false;
  }

  #formatPage(): boolean {
    if (this.#readOnly) return false;
    const edits = formatDocument(parse(this.#doc.text), this.#doc.style);
    if (!edits.length) return false;
    this.#doc.apply(edits, { userEvent: 'input.format' });
    this.#announce('Page formatted');
    return true;
  }

  // ---------------------------------------------------------------------------------------------- tables

  #table(op: TableOp): boolean {
    const view = this.#wys?.view;
    if (!view || !isInTable(view.state)) return false;
    const state = view.state;
    const dispatch = (tr: Transaction) => view.dispatch(tr);
    const rect = selectedRect(state);
    switch (op) {
      case 'addRowBefore':
        return addRowBefore(state, dispatch);
      case 'addRowAfter':
        return addRowAfter(state, dispatch);
      case 'addColumnBefore':
        return addColumnBefore(state, dispatch);
      case 'addColumnAfter':
        return addColumnAfter(state, dispatch);
      case 'deleteRow':
        if (rect.map.height <= 1) return deleteTable(state, dispatch);
        return deleteRow(state, dispatch);
      case 'deleteColumn':
        if (rect.map.width <= 1) return deleteTable(state, dispatch);
        return deleteColumn(state, dispatch);
      case 'deleteTable':
        return deleteTable(state, dispatch);
      case 'moveRowUp':
        return rect.top > 0 && moveTableRow({ from: rect.top, to: rect.top - 1, select: true })(state, dispatch);
      case 'moveRowDown':
        return rect.top < rect.map.height - 1 && moveTableRow({ from: rect.top, to: rect.top + 1, select: true })(state, dispatch);
      case 'moveColumnLeft':
        return rect.left > 0 && moveTableColumn({ from: rect.left, to: rect.left - 1, select: true })(state, dispatch);
      case 'moveColumnRight':
        return rect.left < rect.map.width - 1 && moveTableColumn({ from: rect.left, to: rect.left + 1, select: true })(state, dispatch);
      case 'alignLeft':
      case 'alignCenter':
      case 'alignRight':
      case 'alignNone': {
        const align = op === 'alignLeft' ? 'left' : op === 'alignCenter' ? 'center' : op === 'alignRight' ? 'right' : null;
        const tr = state.tr;
        const map = TableMap.get(rect.table);
        const done = new Set<number>();
        for (let col = rect.left; col < rect.right; col++)
          for (let row = 0; row < map.height; row++) {
            const cellPos = map.map[row * map.width + col]!;
            if (done.has(cellPos)) continue;
            done.add(cellPos);
            const cell = rect.table.nodeAt(cellPos);
            if (cell) tr.setNodeMarkup(rect.tableStart + cellPos, undefined, { ...cell.attrs, align });
          }
        dispatch(tr);
        return true;
      }
      case 'formatTable': {
        // Q-06: cell edits leave rows ragged; "Format table" realigns the whole table (top-level tables).
        const $from = state.selection.$from;
        const top = $from.node(1);
        const id = top?.type.name === NODE.table ? (top.attrs['blockId'] as string | null) : null;
        if (!id) return false;
        const edits = formatBlock(this.#doc.text, this.#doc.projection, id, this.#doc.style);
        if (!edits.length) return false;
        this.#doc.apply(edits, { userEvent: 'input.format' });
        this.#announce('Table formatted');
        return true;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------- slash menu

  #slashItems(): SlashItem[] {
    const view = this.#mode === 'wysiwyg' ? this.#wys?.view : null;
    const s = view ? getSlash(view.state) : null;
    if (!s) return [];
    const host = this.#opts.host;
    // The draw.io item names the format the host creates (FR-DIO-03/04; `.drawio.png` when the host does not say).
    const format = host.diagramFormat?.();
    return filterSlashItems(s.query)
      .filter((i) => i.id !== 'drawio' || host.createDiagram !== undefined)
      .map((i) => (i.id === 'drawio' && format ? { ...i, hint: `.${format}` } : i));
  }

  #onSlashKey(s: SlashState, key: string): boolean {
    const view = this.#wys?.view;
    if (!view) return false;
    const items = this.#slashItems();
    if (key === 'Escape') {
      view.dispatch(slashMeta(view.state.tr, { close: true }));
      return true;
    }
    if (key === 'Enter' || key === 'Tab') {
      const item = items[Math.min(s.index, items.length - 1)];
      if (!item) {
        view.dispatch(slashMeta(view.state.tr, { close: true }));
        return key === 'Tab';
      }
      this.#chooseSlash(item);
      return true;
    }
    if (!items.length) return false;
    const next = moveSlashIndex(items, Math.min(s.index, items.length - 1), key as 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight');
    view.dispatch(slashMeta(view.state.tr, { index: next }));
    return true;
  }

  #chooseSlash(item: SlashItem): void {
    const view = this.#wys?.view;
    if (!view) return;
    const s = getSlash(view.state);
    if (!s) return;
    const removeQuery: Command = (state, dispatch) => {
      if (dispatch) dispatch(slashMeta(state.tr.delete(s.from, state.selection.from), { close: true }));
      return true;
    };
    if (item.id === 'image' || item.id === 'drawio') {
      removeQuery(view.state, (tr) => view.dispatch(tr));
      void this.#insertAsync(item.id);
      return;
    }
    const nodes = blockFor(view.state.schema, item.id);
    if (!nodes) return;
    const tr = sequence(view.state, [removeQuery, insertBlocks(nodes)]);
    if (!tr) return;
    slashMeta(tr, { close: true });
    view.dispatch(tr);
    view.focus();
    if (item.id === 'code') this.#openPickerAtSelection();
    this.#announce(`${item.label} inserted`);
  }

  #slashCommand(op: 'open' | 'close' | 'choose' | 'up' | 'down' | 'left' | 'right', query?: string): boolean {
    const view = this.#wys?.view;
    if (!view) return false;
    const s = getSlash(view.state);
    switch (op) {
      case 'open': {
        const state = view.state;
        const { $from } = state.selection;
        let tr = state.tr;
        let from: number;
        if ($from.parent.isTextblock && $from.parent.content.size === 0 && $from.parent.type.name === NODE.paragraph) {
          from = $from.pos;
          tr = tr.insertText(`/${query ?? ''}`, from);
        } else {
          const after = $from.depth > 0 ? $from.after(1) : state.doc.content.size;
          tr = tr.insert(after, state.schema.nodes[NODE.paragraph]!.create(null, state.schema.text(`/${query ?? ''}`)));
          from = after + 1;
          tr.setSelection(TextSelection.create(tr.doc, from + 1 + (query ?? '').length));
        }
        view.dispatch(slashMeta(tr, { open: from }));
        view.focus();
        return true;
      }
      case 'close':
        if (!s) return false;
        view.dispatch(slashMeta(view.state.tr, { close: true }));
        return true;
      case 'choose': {
        const items = this.#slashItems();
        const item = s ? items[Math.min(s.index, items.length - 1)] : undefined;
        if (!item) return false;
        this.#chooseSlash(item);
        return true;
      }
      default: {
        if (!s) return false;
        const key = op === 'up' ? 'ArrowUp' : op === 'down' ? 'ArrowDown' : op === 'left' ? 'ArrowLeft' : 'ArrowRight';
        return this.#onSlashKey(s, key);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------- find (internal)

  /** @internal */
  get findTarget(): { mode: EditorMode; wys: Wysiwyg | null; src: Source | null; chrome: Chrome | null } {
    return { mode: this.#mode, wys: this.#wys, src: this.#src, chrome: this.#chrome };
  }
}

function sameState(a: EditorViewState, b: EditorViewState): boolean {
  if (a === b) return true;
  return (
    a.mode === b.mode &&
    a.focused === b.focused &&
    a.cursor === b.cursor &&
    a.offsets === b.offsets &&
    a.selection.empty === b.selection.empty &&
    a.selection.blockType === b.selection.blockType &&
    a.selection.anchorRect === b.selection.anchorRect &&
    a.selection.marks.bold === b.selection.marks.bold &&
    a.selection.marks.italic === b.selection.marks.italic &&
    a.selection.marks.strike === b.selection.marks.strike &&
    a.selection.marks.code === b.selection.marks.code &&
    a.selection.marks.link === b.selection.marks.link &&
    a.activeBlock === b.activeBlock &&
    ((a.slashMenu === null && b.slashMenu === null) ||
      (a.slashMenu !== null &&
        b.slashMenu !== null &&
        a.slashMenu.query === b.slashMenu.query &&
        a.slashMenu.activeIndex === b.slashMenu.activeIndex &&
        a.slashMenu.items.length === b.slashMenu.items.length)) &&
    a.inTable === b.inTable &&
    a.canUndo === b.canUndo &&
    a.canRedo === b.canRedo &&
    a.dirty === b.dirty &&
    a.readOnly === b.readOnly
  );
}

function pickWithInput(doc: Document): Promise<File[]> {
  return new Promise((resolve) => {
    const input = doc.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.addEventListener('change', () => resolve(Array.from(input.files ?? [])));
    input.click();
  });
}

/**
 * prosemirror-search marks a replacement with `marksAcross`, which drops a mark that is not inclusive (a link) when the
 * text right after the match lacks it: replacing a link's whole text, or its end, unlinked it. A mark that the first
 * and the last matched characters both carry stays on the replacement (FR-EDIT-17).
 */
class MarkKeepingQuery extends SearchQuery {
  override getReplacements(state: EditorState, result: SearchResult): ReturnType<SearchQuery['getReplacements']> {
    const ranges = super.getReplacements(state, result);
    if (result.to <= result.from) return ranges;
    const last = state.doc.nodeAt(result.to - 1)?.marks ?? [];
    const kept = (state.doc.nodeAt(result.from)?.marks ?? []).filter((m) => m.type.spec.inclusive === false && m.isInSet(last));
    if (!kept.length) return ranges;
    return ranges.map((r) => {
      const nodes: PMNode[] = [];
      r.insert.content.forEach((n) => nodes.push(n.isInline ? n.mark(kept.reduce((set, m) => m.addToSet(set), n.marks)) : n));
      return { ...r, insert: new Slice(Fragment.from(nodes), r.insert.openStart, r.insert.openEnd) };
    });
  }
}

/** Find and replace in both modes (FR-EDIT-17): `prosemirror-search` (replacements are printed) / `@codemirror/search`. */
class FindImpl implements FindController {
  readonly #store = new ValueStore<FindState>({ query: '', matches: 0, current: 0, caseSensitive: false, regexp: false, open: false });

  constructor(private readonly c: Controller) {}

  get state(): Observable<FindState> {
    return this.#store;
  }

  get(): FindState {
    return this.#store.get();
  }

  open(o: { replace?: boolean } = {}): void {
    const t = this.c.findTarget;
    let initial = '';
    if (t.mode === 'wysiwyg' && t.wys) {
      const s = t.wys.view.state;
      if (!s.selection.empty && s.selection.$from.sameParent(s.selection.$to)) initial = s.doc.textBetween(s.selection.from, s.selection.to);
    } else if (t.src) {
      const m = t.src.view.state.selection.main;
      if (!m.empty) initial = t.src.view.state.sliceDoc(m.from, m.to).split('\n')[0] ?? '';
    }
    this.#store.set({ ...this.#store.get(), open: true, ...(initial ? { query: initial } : {}) });
    if (t.chrome) t.chrome.openFind(o.replace === true, initial || this.#store.get().query);
    else this.refresh(true);
  }

  setQuery(q: string, o: { caseSensitive?: boolean; regexp?: boolean } = {}): void {
    const cur = this.#store.get();
    this.#store.set({ ...cur, query: q, caseSensitive: o.caseSensitive ?? cur.caseSensitive, regexp: o.regexp ?? cur.regexp, open: true });
    this.refresh(true);
  }

  /** Re-applies the query to the active view and recounts the matches. */
  refresh(apply: boolean, replace = ''): void {
    const t = this.c.findTarget;
    const s = this.#store.get();
    let count = 0;
    let current = 0;
    if (t.mode === 'wysiwyg' && t.wys) {
      const view = t.wys.view;
      const query = new MarkKeepingQuery({ search: s.query, caseSensitive: s.caseSensitive, regexp: s.regexp, replace });
      if (apply || !getSearchState(view.state)?.query.eq(query)) view.dispatch(setSearchState(view.state.tr, query).setMeta(BRIDGE_META, true));
      if (query.valid && s.query) {
        const sel = view.state.selection;
        let pos = 0;
        for (let r = query.findNext(view.state, pos); r && count < 10_000; r = query.findNext(view.state, pos)) {
          count++;
          if (r.from === sel.from && r.to === sel.to) current = count;
          pos = r.to > r.from ? r.to : r.to + 1;
          if (pos > view.state.doc.content.size) break;
        }
      }
    } else if (t.src) {
      if (apply) t.src.setQuery(s.query, { caseSensitive: s.caseSensitive, regexp: s.regexp, replace });
      ({ count, current } = t.src.matches());
    }
    if (count !== s.matches || current !== s.current) this.#store.set({ ...this.#store.get(), matches: count, current });
  }

  next(): void {
    const t = this.c.findTarget;
    if (t.mode === 'wysiwyg' && t.wys) pmFindNext(t.wys.view.state, t.wys.view.dispatch);
    else t.src?.findNext();
    this.refresh(false);
  }

  previous(): void {
    const t = this.c.findTarget;
    if (t.mode === 'wysiwyg' && t.wys) pmFindPrev(t.wys.view.state, t.wys.view.dispatch);
    else t.src?.findPrevious();
    this.refresh(false);
  }

  replace(replacement: string): void {
    const t = this.c.findTarget;
    if (t.mode === 'wysiwyg' && t.wys) {
      this.refresh(true, replacement);
      pmReplaceNext(t.wys.view.state, t.wys.view.dispatch);
    } else t.src?.replace(replacement);
    this.refresh(false);
  }

  replaceAll(replacement: string): void {
    const t = this.c.findTarget;
    if (t.mode === 'wysiwyg' && t.wys) {
      this.refresh(true, replacement);
      pmReplaceAll(t.wys.view.state, t.wys.view.dispatch);
    } else t.src?.replaceAll(replacement);
    this.refresh(false);
  }

  close(): void {
    const t = this.c.findTarget;
    this.#store.set({ ...this.#store.get(), open: false, matches: 0, current: 0 });
    if (t.wys) t.wys.view.dispatch(setSearchState(t.wys.view.state.tr, new SearchQuery({ search: '' })).setMeta(BRIDGE_META, true));
    if (t.src) t.src.setQuery('', { caseSensitive: false, regexp: false });
    t.chrome?.closeFind();
    this.c.focus();
  }
}

/**
 * Creates the editor surface in `parent`. WYSIWYG uses `prosemirror-view` with node views (code blocks and Mermaid
 * with embedded CodeMirror + live preview, math popover, raw blocks as CodeMirror boxes, tables via
 * `prosemirror-tables`); Source uses `@codemirror/view` with `lang-markdown` (Lezer for highlighting only, always
 * LF text) and the monochrome token styles of Source.md §2.4. Both are views of `options.document`.
 */
export function createEditor(options: EditorOptions): EditorController {
  return new Controller(options);
}

export type { Controller };
