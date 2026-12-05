import { RangeSet, StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { EditorView as CMView, GutterMarker, gutter } from '@codemirror/view';
import { BRIDGE_META, offsetRangeToPm, type Projection } from '@gitedit/md-bridge';
import { mapOffset, type TextEdit } from '@gitedit/text';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import { AddMarkStep, RemoveMarkStep, ReplaceStep } from 'prosemirror-transform';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import type { EditorChangeMark } from '../types';
import { h } from './dom';

/**
 * Change marks (FR-AI-27, D-36; AiChat and AiSourceMarks boards): a bar beside every block that an AI edit changed
 * (`ai`, a solid purple bar) or that changed outside GitEdit.md while the page was open (`external`, a dashed bar in
 * the git "modified" colour), in WYSIWYG (a node decoration whose `::before` draws the bar left of the block) and in
 * Source (a gutter between the line numbers and the text). Hovering the bar shows who changed it and when. The kinds
 * differ in shape and in the hover text, not only in colour. The app owns the marks (it maps them through every change
 * and drops them on commit) and sends them again whenever they change.
 *
 * Typing must not wait for the marks (D-36 keeps them until commit, so pages often carry many): the store moves its
 * list through every change itself ({@link ChangeMarkStore.map}) and both views map their bars with the text, so a list
 * the app sends for marks that only moved changes nothing. The views rebuild from the store only when marks were added
 * or removed, when an edit touched a mark (Enter inside it makes two blocks) and when the projection replaced blocks.
 */
export class ChangeMarkStore {
  #list: readonly EditorChangeMark[] = [];
  #version = 0;
  get list(): readonly EditorChangeMark[] {
    return this.#list;
  }
  get version(): number {
    return this.#version;
  }
  /** Replaces the list; `false` when it equals the current one (ids, kinds, authors, times and offsets). */
  set(marks: readonly EditorChangeMark[]): boolean {
    if (sameMarks(this.#list, marks)) return false;
    this.#list = marks;
    this.#version++;
    return true;
  }
  /**
   * Moves the marks through a change (`edits` relative to the text the list refers to), the way the app does. Returns
   * `list` when a mark went (its text was deleted or all replaced): its bar must go, and the app's next list equals
   * this one, so nothing else would remove it. `touch` when an edit touched a mark: the blocks and lines it covers may
   * differ now, so the views rebuild. `null`: the mapped bars are right.
   */
  map(edits: readonly TextEdit[]): 'list' | 'touch' | null {
    const r = mapChangeMarks(this.#list, edits);
    const dropped = r.marks.length !== this.#list.length;
    this.#list = r.marks;
    if (dropped) this.#version++;
    return dropped ? 'list' : r.touched ? 'touch' : null;
  }
}

/**
 * The marks after a change (`edits` sorted and relative to the marks' text), as the app's `FileMarks.map` moves them:
 * an edit that replaces all of a mark's text or deletes it takes the mark away. `touched`: an edit touched a mark.
 * Returns `marks` itself when nothing moved.
 */
export function mapChangeMarks(marks: readonly EditorChangeMark[], edits: readonly TextEdit[]): { marks: readonly EditorChangeMark[]; touched: boolean } {
  if (!marks.length || !edits.length) return { marks, touched: false };
  let touched = false;
  let moved = false;
  const out: EditorChangeMark[] = [];
  for (const m of marks) {
    if (!touched && edits.some((e) => e.from <= m.to && e.to >= m.from)) touched = true;
    const replaced = m.to > m.from && edits.some((e) => e.from <= m.from && e.to >= m.to && e.to > e.from);
    const from = mapOffset(edits, m.from, 1);
    const to = Math.max(from, mapOffset(edits, m.to, -1));
    if (replaced || to === from) {
      moved = true;
      continue;
    }
    if (from === m.from && to === m.to) out.push(m);
    else {
      moved = true;
      out.push({ ...m, from, to });
    }
  }
  return { marks: moved ? out : marks, touched };
}

function sameMarks(a: readonly EditorChangeMark[], b: readonly EditorChangeMark[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((m, i) => {
    const n = b[i]!;
    return m.id === n.id && m.kind === n.kind && m.from === n.from && m.to === n.to && m.by === n.by && m.at === n.at;
  });
}

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "Changed by Claude Code · 10:51" / "Changed outside GitEdit.md · 10:51" (the bar's accessible name, the card's first line). */
export function changeMarkTitle(m: Pick<EditorChangeMark, 'kind' | 'by' | 'at'>): string {
  const t = clock(m.at);
  const who = m.kind === 'external' ? 'Changed outside GitEdit.md' : `Changed by ${m.by}`;
  return `${who}${t ? ` · ${t}` : ''}`;
}

/** The card's second line. */
export function changeMarkNote(m: Pick<EditorChangeMark, 'kind'>): string {
  return m.kind === 'external' ? 'Another program changed this while the page was open. Marked until you commit.' : 'Marked until you commit.';
}

const kindClass = (m: Pick<EditorChangeMark, 'kind'>) => (m.kind === 'external' ? 'is-external' : 'is-ai');

// ------------------------------------------------------------------------------------------------ WYSIWYG

/** The bars, and whether they still sit where a rebuild would put them (built, or mapped through typing only). */
interface MarksState {
  readonly set: DecorationSet;
  readonly exact: boolean;
}

export const changeMarksKey = new PluginKey<MarksState>('gitedit-change-marks');

/**
 * Every step of `tr` changes text or inline marks inside one textblock (typing, deleting characters, bold): the
 * mapped bars stay on their blocks. Enter, joining blocks or a new block type may move a mark onto other blocks.
 */
function inlineOnly(tr: Transaction): boolean {
  return tr.steps.every((step, i) => {
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) return true;
    if (!(step instanceof ReplaceStep) || step.slice.openStart || step.slice.openEnd) return false;
    let inline = true;
    step.slice.content.forEach((n) => {
      if (!n.isInline) inline = false;
    });
    if (!inline) return false;
    // Inline content is only ever inserted into a textblock; a deletion must stay inside one.
    if (step.from === step.to) return true;
    const $from = tr.docs[i]!.resolve(step.from);
    return $from.parent.isTextblock && step.to <= $from.end();
  });
}

/** The WYSIWYG bars still sit where a rebuild would put them: only typing happened since they were built ({@link inlineOnly}). */
export function changeMarksExact(state: EditorState): boolean {
  return changeMarksKey.getState(state)?.exact !== false;
}

/**
 * The blocks `m` touches: textblocks and atom blocks (images, diagrams, code with a node view) between its ends.
 * `starts`: the position of each top-level node, so a mark costs O(log blocks + its own blocks).
 */
function blocksOf(doc: PMNode, starts: readonly number[], projection: Projection, m: EditorChangeMark): { pos: number; node: PMNode }[] {
  let r: { from: number; to: number };
  try {
    r = offsetRangeToPm(projection, m.from, Math.max(m.from, m.to));
  } catch {
    return [];
  }
  const size = doc.content.size;
  const from = Math.max(0, Math.min(size, r.from));
  const to = Math.min(size, Math.max(Math.max(from, Math.min(size, r.to)), from + 1));
  const out: { pos: number; node: PMNode }[] = [];
  const visit = (node: PMNode, pos: number): boolean => {
    if (node.isTextblock || (node.isBlock && node.isAtom)) {
      out.push({ pos, node });
      return false;
    }
    return true;
  };
  // What `doc.nodesBetween(from, to)` visits, from the first top-level node that ends after `from`.
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= from) lo = mid + 1;
    else hi = mid;
  }
  for (let k = Math.max(0, lo - 1); k < doc.childCount && starts[k]! < to; k++) {
    const child = doc.child(k);
    const pos = starts[k]!;
    if (pos + child.nodeSize <= from) continue;
    if (visit(child, pos) && child.content.size) child.nodesBetween(Math.max(0, from - pos - 1), Math.min(child.content.size, to - pos - 1), visit, pos + 1);
  }
  return out;
}

function buildSet(doc: PMNode, projection: Projection, store: ChangeMarkStore): DecorationSet | null {
  if (projection.doc !== doc && projection.doc.content.size !== doc.content.size) return null;
  if (!store.list.length) return DecorationSet.empty;
  const seen = new Map<number, Decoration>();
  const starts: number[] = [];
  let at = 0;
  doc.forEach((child) => {
    starts.push(at);
    at += child.nodeSize;
  });
  // The latest mark of a block wins (a block changed by AI, then outside GitEdit.md, shows the outside change).
  const list = [...store.list].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  for (const m of list) {
    for (const { pos, node } of blocksOf(doc, starts, projection, m)) {
      if (seen.has(pos)) continue;
      seen.set(pos, Decoration.node(pos, pos + node.nodeSize, { class: `ge-ed-changed ${kindClass(m)}`, 'data-change-mark': m.id }, { mark: m.id }));
    }
  }
  return seen.size ? DecorationSet.create(doc, [...seen.values()]) : DecorationSet.empty;
}

/** The marks plugin of the WYSIWYG view, with the hover card over the bars (placed in the chrome layer). */
export function changeMarksPlugin(store: ChangeMarkStore, projection: () => Projection, layer: HTMLElement): Plugin {
  const card = h('div', { class: 'ge-ed-change-card', role: 'tooltip', hidden: true });
  let shownFor: HTMLElement | null = null;
  const hide = () => {
    card.hidden = true;
    shownFor = null;
  };
  const show = (view: EditorView, block: HTMLElement) => {
    if (shownFor === block) return;
    const m = store.list.find((x) => x.id === block.dataset['changeMark']);
    if (!m) return hide();
    if (!card.isConnected) layer.append(card);
    card.replaceChildren(
      h(
        'span',
        { class: 'ge-ed-change-card__title' },
        h('span', { class: `ge-ed-change-card__dot ${kindClass(m)}`, 'aria-hidden': 'true' }),
        changeMarkTitle(m),
      ),
      h('span', { class: 'ge-ed-change-card__note' }, changeMarkNote(m)),
    );
    const root = layer.parentElement ?? view.dom;
    const rb = root.getBoundingClientRect();
    const bb = block.getBoundingClientRect();
    card.style.left = `${Math.max(4, bb.left - rb.left - 24)}px`;
    card.style.top = `${bb.bottom - rb.top + 6}px`;
    card.hidden = false;
    shownFor = block;
  };
  return new Plugin<MarksState>({
    key: changeMarksKey,
    state: {
      init: (_c, state) => ({ set: buildSet(state.doc, projection(), store) ?? DecorationSet.empty, exact: true }),
      apply(tr: Transaction, v, _old, next): MarksState {
        // Rebuilt when the controller asks and when the projection replaced blocks (undo and redo, Source edits,
        // outside changes: new nodes lose their decorations); typing and selection changes map the bars (D-36).
        if (tr.getMeta(changeMarksKey) || (tr.docChanged && tr.getMeta(BRIDGE_META))) {
          const set = buildSet(next.doc, projection(), store);
          return set ? { set, exact: true } : { set: v.set.map(tr.mapping, tr.doc), exact: false };
        }
        if (!tr.docChanged) return v;
        return { set: v.set.map(tr.mapping, tr.doc), exact: v.exact && inlineOnly(tr) };
      },
    },
    props: {
      decorations: (state) => changeMarksKey.getState(state)?.set ?? null,
      handleDOMEvents: {
        mousemove(view, e) {
          const target = e.target instanceof Element ? e.target.closest<HTMLElement>('.ge-ed-changed') : null;
          // The bar is the block's `::before`, left of its box: pointer events on it go to the block.
          if (target && view.dom.contains(target) && e.clientX < target.getBoundingClientRect().left) show(view, target);
          else hide();
          return false;
        },
        mouseleave() {
          hide();
          return false;
        },
        keydown() {
          hide();
          return false;
        },
      },
    },
    view: () => ({
      destroy: () => card.remove(),
    }),
  });
}

/** Tags a transaction that only rebuilds the change marks. */
export function changeMarksMeta(tr: Transaction): Transaction {
  return tr.setMeta(changeMarksKey, true).setMeta(BRIDGE_META, true).setMeta('addToHistory', false);
}

// ------------------------------------------------------------------------------------------------ Source

class ChangeBar extends GutterMarker {
  constructor(
    readonly kind: EditorChangeMark['kind'],
    readonly label: string,
    readonly first: boolean,
    readonly last: boolean,
  ) {
    super();
  }
  override eq(other: ChangeBar): boolean {
    return other.kind === this.kind && other.label === this.label && other.first === this.first && other.last === this.last;
  }
  override toDOM(): Node {
    return h('span', {
      class: `ge-ed-change-bar ${kindClass(this)}${this.first ? ' is-first' : ''}${this.last ? ' is-last' : ''}`,
      role: 'img',
      'aria-label': this.label,
      title: this.label,
    });
  }
}

const replaceChangeMarks = StateEffect.define<null>();

function cmBuild(store: ChangeMarkStore, doc: CMView['state']['doc']): RangeSet<GutterMarker> {
  const ranges: Range<GutterMarker>[] = [];
  const lines = new Map<number, { kind: EditorChangeMark['kind']; label: string; at: string }>();
  for (const m of store.list) {
    const from = Math.max(0, Math.min(doc.length, m.from));
    const to = Math.max(from, Math.min(doc.length, m.to));
    const a = doc.lineAt(from).number;
    // A mark that ends at the start of a line (its text ended with a newline) leaves that line out.
    let b = doc.lineAt(to).number;
    if (b > a && doc.line(b).from === to) b--;
    for (let n = a; n <= b; n++) {
      const prev = lines.get(n);
      // The latest mark of a line wins.
      if (prev && prev.at >= m.at) continue;
      lines.set(n, { kind: m.kind, label: `${changeMarkTitle(m)}. ${changeMarkNote(m)}`, at: m.at });
    }
  }
  // Neighbouring marked lines of one kind form one bar.
  for (const [n, v] of [...lines].sort((x, y) => x[0] - y[0])) {
    const first = lines.get(n - 1)?.kind !== v.kind;
    const last = lines.get(n + 1)?.kind !== v.kind;
    ranges.push(new ChangeBar(v.kind, v.label, first, last).range(doc.line(n).from));
  }
  return RangeSet.of(ranges, true);
}

/** The Source view's change marks gutter (after the line numbers). */
export function cmChangeMarks(store: ChangeMarkStore): Extension {
  const field = StateField.define<RangeSet<GutterMarker>>({
    create: (state) => cmBuild(store, state.doc),
    update(set, tr) {
      if (tr.effects.some((e) => e.is(replaceChangeMarks))) return cmBuild(store, tr.state.doc);
      return tr.docChanged ? set.map(tr.changes) : set;
    },
  });
  return [
    field,
    gutter({
      class: 'ge-ed-change-gutter',
      markers: (view) => view.state.field(field),
      initialSpacer: () => new ChangeBar('ai', '', true, true),
    }),
  ];
}

/** The effect that rebuilds the Source marks from the store. */
export const cmChangeMarksEffect = (): StateEffect<null> => replaceChangeMarks.of(null);
