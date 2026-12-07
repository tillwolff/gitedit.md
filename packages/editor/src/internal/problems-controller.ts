import { ValueStore, type Observable } from '@gitedit/platform';
import type { CanonicalDocument } from '@gitedit/md-bridge';
import { mapOffset, type TextEdit } from '@gitedit/text';
import type { EditorEvent, EditorMode, EditorProblem, ProblemsController, ProblemsState } from '../types';
import type { EditorContext } from './context';
import { ProblemCard, type CardVia } from './problem-card';
import { cmProblemEffects, pmProblemRange, pmProblemsAt, problemsKey, problemsMeta } from './problem-decorations';
import type { LiveProblem, ProblemStore, SetResult } from './problems';
import type { Source } from './source';
import type { Wysiwyg } from './wysiwyg';

/**
 * `EditorController.problems` (FR-CHECK-03, 06, 07, 08): keeps the decorations of both views in step with the
 * {@link ProblemStore}, the active problem, the card (hover with a delay, `Mod-.`, F8 / Shift-F8, `reveal`) and fixes.
 *
 * Mapping happens eagerly on every canonical change ({@link ProblemsImpl.onChange}, so a corrective projection adopted
 * in the middle of a WYSIWYG dispatch is decorated at the right offsets); removals are reported and the WYSIWYG
 * decorations cleaned up once the dispatch is done ({@link ProblemsImpl.flush}). Problems a change brings back (an
 * undo restored the text they were removed from, B8) are decorated by rebuilding both views at that point.
 */

type Rect = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };

export interface ProblemsHost {
  readonly doc: CanonicalDocument;
  readonly ctx: EditorContext;
  readonly store: ProblemStore;
  mode(): EditorMode;
  /** The WYSIWYG view while it is shown. */
  wys(): Wysiwyg | null;
  /** The Source view if it exists (it mirrors every change, shown or not). */
  src(): Source | null;
  /** The element that scrolls the shown mode. */
  scroller(): HTMLElement | null;
  readOnly(): boolean;
  emit(event: EditorEvent): void;
  announce(message: string): void;
  focus(): void;
  scrollToOffset(offset: number, align: 'start' | 'center'): void;
  /** Hides the formatting toolbar until the selection changes (a revealed problem is selected to be seen). */
  suppressToolbar(): void;
}

/** Pointer rest time before a hover card opens, and the grace time before it closes. */
const HOVER_OPEN_MS = 350;
const HOVER_CLOSE_MS = 300;
/** Above this many changed problems a `set` rebuilds the views instead of patching them. */
const PATCH_LIMIT = 64;

const SEVERITY_LABEL = { error: 'Error', warning: 'Warning', info: 'Info' } as const;

function escapeAttr(value: string): string {
  return value.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\a ');
}

function firstRect(el: Element): Rect {
  const rects = el.getClientRects();
  return rects.length ? rects[0]! : el.getBoundingClientRect();
}

export class ProblemsImpl implements ProblemsController {
  readonly #h: ProblemsHost;
  readonly #state = new ValueStore<ProblemsState>({ count: 0, activeId: null });
  readonly #card: ProblemCard | null;
  #active: string | null = null;
  /** The canonical selection when the active problem was revealed or its card opened. */
  #snap: { readonly anchor: number; readonly head: number } | null = null;
  #pendingRemoved: string[] = [];
  /** A change being delivered brought removed problems back (an undo): rebuild the views at the next flush. */
  #restored = false;
  /** The problem a fix is being applied to (not reported as edited). */
  #fixing: string | null = null;
  #hoverTimer: ReturnType<typeof setTimeout> | null = null;
  #hoverId: string | null = null;
  #closeTimer: ReturnType<typeof setTimeout> | null = null;
  #placeRaf = 0;
  /** F8 / the card's arrows move from one problem to the next: the selection change must not end the card. */
  #navigating = false;
  #destroyed = false;
  readonly #root: HTMLElement;
  /** The canonical document (CodeMirror `Text`) the store's offsets refer to. */
  #basis: unknown;
  /** The last canonical document this controller processed (a newer one is a change still being delivered). */
  #seen: unknown;
  /** A view could not be updated when the store changed (mid-update, or a change in flight): rebuild both later. */
  #viewsDirty = false;

  constructor(host: ProblemsHost) {
    this.#h = host;
    this.#root = host.ctx.root;
    this.#basis = host.doc.state.doc;
    this.#seen = host.doc.state.doc;
    this.#card = host.ctx.chrome
      ? new ProblemCard(host.ctx.layer, host.ctx.root, {
          navigate: (dir) => this.#step(dir),
          fix: (id, index) => this.#fixFromCard(id, index),
          action: (id, action) => this.#h.emit({ type: 'problem-action', id, action }),
          closed: (id, refocus) => this.#cardClosed(id, refocus),
          readOnly: () => this.#h.readOnly(),
        })
      : null;
    if (this.#card) {
      this.#root.addEventListener('mousemove', this.#onMove);
      this.#root.addEventListener('mouseleave', this.#onLeave);
      this.#root.addEventListener('scroll', this.#onScroll, true);
    }
  }

  // ---------------------------------------------------------------------------------------------- public API

  get state(): Observable<ProblemsState> {
    return this.#state;
  }

  set(problems: readonly EditorProblem[], o: { readonly known?: Iterable<string> } = {}): void {
    if (this.#destroyed) return;
    const store = this.#h.store;
    const before = store.version;
    const diff = store.set(problems, this.#h.doc.text, o.known);
    // Offsets of the text as it is now, even when a change of it has not reached this controller yet.
    this.#basis = this.#h.doc.state.doc;
    if (diff.removed.size || diff.added.length) this.#push(diff, before);
    if (this.#active !== null && !store.has(this.#active)) this.#setActive(null);
    this.#refreshCard();
    this.#publishState();
  }

  next(): boolean {
    return this.#step(1);
  }

  previous(): boolean {
    return this.#step(-1);
  }

  reveal(id: string, o: { readonly openCard?: boolean } = {}): boolean {
    if (this.#destroyed) return false;
    const p = this.#h.store.get(id);
    if (!p) return false;
    if (this.#h.mode() === 'source') {
      const src = this.#h.src();
      if (!src) return false;
      src.selectRange(p.from, p.to);
    } else {
      const wys = this.#h.wys();
      if (!wys) return false;
      wys.selectProblem(p.from, p.to);
      this.#h.suppressToolbar();
      this.#centerIfOffscreen(p);
    }
    this.#setActive(id);
    this.#snapshot();
    if (o.openCard) this.#openCard(id, 'key', false);
    this.#publishState();
    return true;
  }

  applyFix(id: string, fixIndex: number): boolean {
    if (this.#destroyed || this.#h.readOnly()) return false;
    const doc = this.#h.doc;
    const store = this.#h.store;
    const p = store.get(id);
    const edits = store.planFix(id, fixIndex, doc.text);
    if (!p || !edits) return false;
    const sel = doc.selection;
    const selFrom = Math.min(sel.anchor, sel.head);
    const selTo = Math.max(sel.anchor, sel.head);
    // A caret or selection at the problem goes to the end of the fixed text; elsewhere it just follows the edit.
    const atProblem = selTo >= p.from && selFrom <= p.to;
    // An undo of the fix brings the problem back (B8): kept with the text before the fix.
    const kept = { problem: store.snapshot(id)!, before: doc.text };
    this.#fixing = id;
    try {
      doc.apply(edits, { userEvent: 'input.fix', ...(atProblem ? { selection: { anchor: mapOffset(edits, p.to, 1) } } : {}) });
    } catch {
      return false;
    } finally {
      this.#fixing = null;
    }
    // A fix that did not touch the problem's own range still resolves it.
    if (store.has(id)) {
      const before = store.version;
      store.remove(id, kept);
      this.#push({ removed: new Set([id]), added: [] }, before);
      this.#afterRemoval();
    }
    this.#h.announce('Fix applied');
    return true;
  }

  // ---------------------------------------------------------------------------------------------- controller hooks

  /**
   * Every canonical change, as it happens (also while the WYSIWYG printer runs). Problems set during this change's
   * delivery (an app listener ahead of the editor) already have offsets in the new text and are not mapped again.
   * The change counts as delivered only at the next {@link ProblemsImpl.flush}, once both views took it: a `set` in
   * between (from the editor's own `change` event, which is emitted before the views are updated) marks the views
   * for a rebuild instead of patching a view that still shows the old text.
   */
  onChange(edits: readonly TextEdit[]): void {
    const post = this.#h.doc.state.doc;
    if (this.#basis !== post) {
      const r = this.#h.store.map(edits, this.#h.doc.text);
      if (r.removed.length) this.#pendingRemoved.push(...r.removed);
      // Problems an undo brought back (B8): both views are rebuilt once they took the change.
      if (r.restored.length) this.#restored = true;
    }
    this.#basis = post;
  }

  /** After the views took a change: drop the decorations of removed problems, report them, update the card. */
  flush(): void {
    if (this.#destroyed) return;
    this.#seen = this.#h.doc.state.doc;
    const removed = this.#pendingRemoved;
    this.#pendingRemoved = [];
    const restored = this.#restored;
    this.#restored = false;
    if (this.#viewsDirty || restored) this.#resync();
    else if (removed.length) {
      const wys = this.#pm();
      const s = wys ? problemsKey.getState(wys.view.state) : undefined;
      if (wys && s && s.version !== this.#h.store.version)
        wys.view.dispatch(
          problemsMeta(wys.view.state.tr, s.version < 0 ? { rebuild: true, active: this.#active } : { patch: { remove: new Set(removed), add: [] } }),
        );
    }
    if (removed.length === 0) {
      if (restored) this.#publishState();
      return;
    }
    this.#afterRemoval();
    const ids = removed.filter((id) => id !== this.#fixing);
    if (ids.length) this.#h.emit({ type: 'problems-changed', ids });
  }

  /** A mode was shown: bring its decorations up to date (a hidden WYSIWYG view is not updated). */
  onShow(): void {
    if (this.#destroyed) return;
    if (this.#viewsDirty) {
      this.#resync();
      return;
    }
    const wys = this.#pm();
    if (wys) {
      const s = problemsKey.getState(wys.view.state);
      if (!s || s.version !== this.#h.store.version || s.active !== this.#active)
        wys.view.dispatch(problemsMeta(wys.view.state.tr, { rebuild: true, active: this.#active }));
    }
    const src = this.#h.mode() === 'source' ? this.#cm() : null;
    if (src && (src.problemsVersion() !== this.#h.store.version || src.problemsActive() !== this.#active))
      src.problemEffects([cmProblemEffects.replace(this.#h.store.version), cmProblemEffects.active(this.#active)]);
  }

  /** The Source view's text was replaced wholesale (a resync): rebuild its decorations. */
  onSourceResync(): void {
    const src = this.#cm();
    if (src) src.problemEffects([cmProblemEffects.replace(this.#h.store.version), cmProblemEffects.active(this.#active)]);
  }

  /** After every state publish: a selection that moved away from a revealed problem ends it (and closes its card). */
  onPublish(): void {
    const snap = this.#snap;
    if (!snap || this.#navigating) return;
    const s = this.#h.doc.selection;
    if (s.anchor === snap.anchor && s.head === snap.head) return;
    this.#snap = null;
    if (this.#card?.isOpen) this.#card.close({ refocus: this.#card.hasFocus() });
    this.#setActive(null);
    this.#publishState();
  }

  /** Keys from any editing surface (WYSIWYG, Source, nested code editors). */
  key(kind: 'next' | 'previous' | 'open' | 'close'): boolean {
    if (this.#destroyed) return false;
    switch (kind) {
      case 'next':
      case 'previous':
        if (this.#h.store.size === 0) {
          this.#h.announce('No problems on this page');
          return false;
        }
        return this.#step(kind === 'next' ? 1 : -1);
      case 'open':
        return this.#openAtCursor();
      case 'close':
        if (!this.#card?.isOpen) return false;
        this.#card.close({ refocus: this.#card.hasFocus() });
        return true;
    }
  }

  /** Closes the card (mode switches). */
  closeCard(): void {
    if (this.#card?.isOpen) this.#card.close({ refocus: this.#card.hasFocus() });
  }

  /** The read-only state changed: the card's fix buttons follow. */
  refresh(): void {
    this.#refreshCard();
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#cancelHover();
    this.#cancelClose();
    if (this.#placeRaf) cancelAnimationFrame(this.#placeRaf);
    this.#root.removeEventListener('mousemove', this.#onMove);
    this.#root.removeEventListener('mouseleave', this.#onLeave);
    this.#root.removeEventListener('scroll', this.#onScroll, true);
    this.#card?.destroy();
  }

  // ---------------------------------------------------------------------------------------------- internals

  #publishState(): void {
    const cur = this.#state.get();
    const count = this.#h.store.size;
    if (cur.count !== count || cur.activeId !== this.#active) this.#state.set({ count, activeId: this.#active });
  }

  #snapshot(): void {
    const s = this.#h.doc.selection;
    this.#snap = { anchor: s.anchor, head: s.head };
  }

  /** A change was committed but has not reached this controller yet (its views are not updated either). */
  #inFlight(): boolean {
    return this.#h.doc.state.doc !== this.#seen;
  }

  /**
   * The shown WYSIWYG view when a problems transaction may be dispatched to it now: not while the printer runs (the
   * view state is about to be replaced) or while a change is still being delivered (the view lags the text).
   * Otherwise the views are marked for a rebuild at the next safe point ({@link ProblemsImpl.flush}).
   */
  #pm(): Wysiwyg | null {
    const wys = this.#h.wys();
    if (!wys) return null;
    if (wys.printing || this.#inFlight()) {
      this.#viewsDirty = true;
      return null;
    }
    return wys;
  }

  /** The Source view when its decorations may be updated (effects wait for the end of its own dispatch). */
  #cm(): Source | null {
    const src = this.#h.src();
    if (!src) return null;
    if (this.#inFlight()) {
      this.#viewsDirty = true;
      return null;
    }
    return src;
  }

  /** Rebuilds both views from the store (after an update had to wait). */
  #resync(): void {
    this.#viewsDirty = false;
    const wys = this.#pm();
    if (wys) wys.view.dispatch(problemsMeta(wys.view.state.tr, { rebuild: true, active: this.#active }));
    const src = this.#cm();
    if (src) src.problemEffects([cmProblemEffects.replace(this.#h.store.version), cmProblemEffects.active(this.#active)]);
  }

  /** Brings both views' decorations to the store after `set` (patches small changes, rebuilds big ones). */
  #push(diff: SetResult, before: number): void {
    const store = this.#h.store;
    const big = diff.removed.size + diff.added.length > PATCH_LIMIT;
    const wys = this.#pm();
    if (wys) {
      const s = problemsKey.getState(wys.view.state);
      const patch = !big && s?.version === before;
      wys.view.dispatch(
        problemsMeta(wys.view.state.tr, patch ? { patch: { remove: diff.removed, add: diff.added } } : { rebuild: true, active: this.#active }),
      );
    }
    const src = this.#cm();
    if (src) {
      const patch = !big && !src.busy && src.problemsVersion() === before;
      src.problemEffects([patch ? cmProblemEffects.patch(diff.removed, diff.added, store.version) : cmProblemEffects.replace(store.version)]);
    }
  }

  #afterRemoval(): void {
    const store = this.#h.store;
    if (this.#card?.isOpen && this.#card.id !== null && !store.has(this.#card.id)) this.#card.close({ refocus: this.#card.hasFocus() });
    if (this.#active !== null && !store.has(this.#active)) this.#setActive(null);
    this.#refreshCard();
    this.#publishState();
  }

  #setActive(id: string | null): void {
    if (id === this.#active) return;
    this.#active = id;
    if (id === null) this.#snap = null;
    const wys = this.#pm();
    if (wys && problemsKey.getState(wys.view.state)?.active !== id) wys.view.dispatch(problemsMeta(wys.view.state.tr, { active: id }));
    this.#cm()?.problemEffects([cmProblemEffects.active(id)]);
  }

  #refreshCard(): void {
    const card = this.#card;
    const id = card?.id ?? null;
    if (!card || id === null) return;
    const store = this.#h.store;
    const p = store.get(id);
    if (!p) {
      card.close({ refocus: card.hasFocus() });
      return;
    }
    card.render(p, store.indexOf(id), store.size);
  }

  #step(dir: 1 | -1): boolean {
    if (this.#destroyed) return false;
    const list = this.#h.store.list;
    const n = list.length;
    if (n === 0) return false;
    const cur = this.#active !== null ? this.#h.store.indexOf(this.#active) : -1;
    let i: number;
    if (cur >= 0) i = (cur + dir + n) % n;
    else {
      const s = this.#h.doc.selection;
      const at = Math.min(s.anchor, s.head);
      if (dir > 0) {
        i = list.findIndex((p) => p.from >= at);
        if (i < 0) i = 0;
      } else {
        i = -1;
        for (let k = n - 1; k >= 0; k--)
          if (list[k]!.from < at) {
            i = k;
            break;
          }
        if (i < 0) i = n - 1;
      }
    }
    const p = list[i]!;
    this.#navigating = true;
    try {
      this.reveal(p.id, { openCard: false });
      // The card moves; a focused arrow button of the card keeps the focus (it is not re-created).
      this.#openCard(p.id, 'key', false);
    } finally {
      this.#navigating = false;
    }
    this.#h.announce(`${SEVERITY_LABEL[p.severity]}: ${p.message} (${i + 1} of ${n})`);
    return true;
  }

  #openAtCursor(): boolean {
    const store = this.#h.store;
    if (store.size === 0) return false;
    let id: string | null = null;
    const wys = this.#h.wys();
    if (wys) {
      const state = wys.view.state;
      const ids = new Set(pmProblemsAt(state, state.selection.head));
      const shown = store.list.filter((p) => ids.has(p.id)).sort((a, b) => a.to - a.from - (b.to - b.from));
      id = shown[0]?.id ?? null;
    } else {
      const s = this.#h.doc.selection;
      id = store.at(s.head)[0]?.id ?? null;
    }
    if (id === null) {
      this.#h.announce('No problem at the cursor');
      return true;
    }
    this.#openCard(id, 'key', true);
    return true;
  }

  #openCard(id: string, via: CardVia, focus: boolean, anchor?: Rect): void {
    const card = this.#card;
    const store = this.#h.store;
    const p = store.get(id);
    if (!card || !p) return;
    this.#cancelHover();
    this.#cancelClose();
    const where = anchor ?? this.#anchor(id);
    if (!where) return;
    card.show(p, store.indexOf(id), store.size, where, { via, focus });
    this.#setActive(id);
    this.#snapshot();
    this.#publishState();
    // Source scrolls in its next measure; WYSIWYG fonts and images may still move things: place again after layout.
    // Counted from this card: a placement still pending for the previous one (F8 pressed again at once, or held
    // down) would run before the view scrolled to this problem and close the card as out of view.
    if (!anchor) this.#schedulePlace(true);
  }

  #cardClosed(id: string, refocus: boolean): void {
    this.#cancelClose();
    if (this.#active === id) this.#setActive(null);
    this.#publishState();
    if (refocus) this.#h.focus();
  }

  #fixFromCard(id: string, index: number): void {
    if (this.applyFix(id, index)) {
      this.#h.emit({ type: 'problem-fix', id, fixIndex: index });
      // The fix changed the page: the editor takes the focus (also after a mouse press while the focus was elsewhere,
      // e.g. in the Problems panel), so Mod-Z undoes the fix right away.
      this.#h.focus();
    } else {
      this.#h.announce('This fix no longer applies');
      this.#refreshCard();
    }
  }

  /** The surface element that shows problem `id`, if rendered. */
  #element(id: string): Element | null {
    const surface = this.#surface();
    return surface?.querySelector(`[data-problem="${escapeAttr(id)}"]`) ?? null;
  }

  #surface(): HTMLElement | null {
    if (this.#h.mode() === 'source') return this.#h.src()?.view.contentDOM ?? null;
    return this.#h.wys()?.view.dom ?? null;
  }

  /** Where the card goes for problem `id`: its first rendered fragment, else the coordinates of its range. */
  #anchor(id: string): Rect | null {
    const el = this.#element(id);
    if (el) return firstRect(el);
    const p = this.#h.store.get(id);
    if (!p) return null;
    try {
      if (this.#h.mode() === 'source') {
        const view = this.#h.src()?.view;
        const c = view?.coordsAtPos(Math.min(p.from, view.state.doc.length));
        if (c) return c;
      } else {
        const view = this.#h.wys()?.view;
        const r = view ? pmProblemRange(view.state, id) : null;
        if (view) {
          const pos = r ? r.from : view.state.selection.from;
          const a = view.coordsAtPos(pos);
          return { left: a.left, top: a.top, right: a.right, bottom: a.bottom };
        }
      }
    } catch {
      /* no layout */
    }
    const s = this.#surface();
    return s ? s.getBoundingClientRect() : null;
  }

  /** Whether `r` is inside the visible part of the scroller. */
  #visible(r: Rect): boolean {
    const sc = this.#h.scroller();
    if (!sc) return true;
    const b = sc.getBoundingClientRect();
    return r.bottom >= b.top && r.top <= b.bottom;
  }

  /** Centers the problem unless it is comfortably on screen already (a 24 px margin). */
  #centerIfOffscreen(p: LiveProblem): void {
    const r = this.#anchor(p.id);
    const b = this.#h.scroller()?.getBoundingClientRect();
    if (r && b && b.height > 0 && r.top >= b.top + 24 && r.bottom <= b.bottom - 24) return;
    this.#h.scrollToOffset(p.from, 'center');
  }

  #schedulePlace(restart = false): void {
    if (this.#placeRaf) {
      if (!restart) return;
      cancelAnimationFrame(this.#placeRaf);
    }
    this.#placeRaf = requestAnimationFrame(() => {
      this.#placeRaf = requestAnimationFrame(() => {
        this.#placeRaf = 0;
        this.#replace();
      });
    });
  }

  /** Re-places the open card on its problem; closes it when the problem scrolled out of view (unless it has focus). */
  #replace(): void {
    const card = this.#card;
    const id = card?.id ?? null;
    if (!card || id === null) return;
    const r = this.#anchor(id);
    if (!r || (!this.#visible(r) && !card.hasFocus())) {
      card.close();
      return;
    }
    card.place(r);
  }

  // ---------------------------------------------------------------------------------------------- hover

  #onScroll = (): void => {
    if (this.#card?.isOpen) this.#schedulePlace();
  };

  #onMove = (e: MouseEvent): void => {
    const card = this.#card;
    if (!card || this.#destroyed) return;
    const target = e.target as Element | null;
    if (target && card.el.contains(target)) {
      this.#cancelClose();
      return;
    }
    const surface = this.#surface();
    const el = target && surface?.contains(target) ? target.closest('[data-problem]') : null;
    const id = el?.getAttribute('data-problem') ?? null;
    if (el && id !== null && e.buttons === 0) {
      if (card.id === id) {
        this.#cancelHover();
        this.#cancelClose();
        return;
      }
      if (this.#hoverId === id) return;
      this.#cancelHover();
      this.#hoverId = id;
      const x = e.clientX;
      const y = e.clientY;
      this.#hoverTimer = setTimeout(() => {
        this.#hoverTimer = null;
        this.#hoverId = null;
        // A keyboard user reading another problem's card keeps it.
        if (!el.isConnected || card.hasFocus() || !this.#h.store.has(id)) return;
        let anchor: Rect = firstRect(el);
        for (const r of Array.from(el.getClientRects())) if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) anchor = r;
        this.#openCard(id, 'hover', false, anchor);
      }, HOVER_OPEN_MS);
      return;
    }
    this.#cancelHover();
    if (card.isOpen && card.via === 'hover') this.#scheduleClose();
  };

  #onLeave = (): void => {
    this.#cancelHover();
    if (this.#card?.isOpen && this.#card.via === 'hover') this.#scheduleClose();
  };

  #scheduleClose(): void {
    if (this.#closeTimer) return;
    this.#closeTimer = setTimeout(() => {
      this.#closeTimer = null;
      const card = this.#card;
      if (card?.isOpen && card.via === 'hover' && !card.hasFocus()) card.close();
    }, HOVER_CLOSE_MS);
  }

  #cancelClose(): void {
    if (this.#closeTimer) clearTimeout(this.#closeTimer);
    this.#closeTimer = null;
  }

  #cancelHover(): void {
    if (this.#hoverTimer) clearTimeout(this.#hoverTimer);
    this.#hoverTimer = null;
    this.#hoverId = null;
  }
}
