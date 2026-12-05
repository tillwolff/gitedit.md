import { baseKeymap, chainCommands, exitCode, pcBaseKeymap } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { undoInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import { Fragment, Slice, type Mark, type Node as PMNode, type ResolvedPos } from 'prosemirror-model';
import { liftTarget } from 'prosemirror-transform';
import { search } from 'prosemirror-search';
import { EditorState, NodeSelection, Selection, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { CellSelection, goToNextCell, handlePaste as pasteCells, isInTable, tableEditing, addRowAfter, selectedRect } from 'prosemirror-tables';
import { EditorView } from 'prosemirror-view';
import { BRIDGE_META, NODE, markdownToSlice, offsetRangeToPm, stripBlockIds, syncTransaction, userEventFor, type Projection } from '@gitedit/md-bridge';
import type { TextEdit } from '@gitedit/text';
import { clipboardToMdast, htmlHasStructure, looksLikeMarkdown } from '../paste';
import { moveCurrentBlock, setBlockType, toggleMark } from './commands';
import type { EditorContext } from './context';
import {
  inZones,
  landFile,
  landInText,
  mapPlaceThrough,
  pendingFiles,
  placeOfSelection,
  placesOf,
  placeToOffsets,
  printedZones,
  type FilePlace,
  type FileTarget,
  type PendingFiles,
} from './file-places';
import { buildInputRules } from './inputrules';
import {
  deleteEmptyAfterList,
  dropListSplit,
  liftEmptyItem,
  liftItemAtStart,
  liftListItem,
  listSplitPlugin,
  sinkListItem,
  splitListItem,
  toggleTask,
} from './lists';
import { inlineOf, mdastToSlice } from './mdast-pm';
import { safeToOffset, safeToPm } from './positions';
import { CodeBlockView, ImageView, RawBlockView, nodeViews, setNestedReadOnly } from './nodeviews';
import { autolinkTargets, gfmTables, uniqueBlockIds } from './plugins';
import { problemsKey, problemsPlugins } from './problem-decorations';
import { changeMarksExact, changeMarksMeta, changeMarksPlugin } from './change-marks';
import { getSlash, slashAllowed, slashMeta, slashPlugin, type SlashState } from './slash';

/**
 * The WYSIWYG mode: a ProseMirror view on the canonical document's projection (D-07, IMPLEMENTATION 3.4).
 *
 * Every transaction is printed through `CanonicalDocument.applyTransaction` synchronously in `dispatchTransaction`
 * (the typing path never waits, NFR-03); a corrective projection is adopted with `syncTransaction` in the same
 * dispatch. Undo/redo never use `prosemirror-history`: they call the canonical history and re-project (FR-EDIT-15).
 */

export interface WysiwygHooks {
  /** After every dispatch (state changed, selection or doc). */
  onUpdate(prev: EditorState, tr: Transaction): void;
  /** Canonical changes queued while the printer ran are emitted now (with the final selection). */
  flushChanges(): void;
  onSlashKey(state: SlashState, key: string): boolean;
  openLinkPicker(): void;
  openFind(replace: boolean): void;
  focusToolbar(): void;
  insertAsset(item: 'image' | 'drawio'): void;
  onFocusChange(focused: boolean): void;
  onPointerMove(e: MouseEvent): void;
  onCorrection(ids: readonly string[]): void;
  onError(err: unknown): void;
  /** The view is shown and current (Edit, not Source): a written file lands through it, else in the canonical text (D-36). */
  shown(): boolean;
}

const URL_RE = /^(https?:\/\/|mailto:)[^\s<>"]+$/i;

/** A change this view printed: the canonical edits and the text before them. */
interface PrintedChange {
  readonly edits: readonly TextEdit[];
  readonly before: string;
}

/**
 * Is `pos` in the same node path in `a` and `b` (same types, starts and sizes)? A correction that only changed
 * attributes there (the `tight` of a list) leaves it meaning the same place, also in an empty line, which has no
 * offset of its own.
 */
function sameShapeAt(a: PMNode, b: PMNode, pos: number): boolean {
  if (pos < 0 || pos > a.content.size || a.content.size !== b.content.size) return false;
  const $a = a.resolve(pos);
  const $b = b.resolve(pos);
  if ($a.depth !== $b.depth) return false;
  for (let d = 1; d <= $a.depth; d++) {
    if ($a.node(d).type !== $b.node(d).type || $a.start(d) !== $b.start(d) || $a.node(d).content.size !== $b.node(d).content.size) return false;
  }
  return true;
}

/** A selection for canonical offsets (text where possible, a node selection on atoms). */
export function selectionAt(doc: PMNode, p: Projection, anchor: number, head: number): Selection {
  const a = Math.max(0, Math.min(doc.content.size, safeToPm(p, anchor, anchor <= head ? 1 : -1)));
  const hd = Math.max(0, Math.min(doc.content.size, safeToPm(p, head, head < anchor ? 1 : -1)));
  const $a = doc.resolve(a);
  const $h = doc.resolve(hd);
  if ($a.parent.inlineContent && $h.parent.inlineContent) return TextSelection.between($a, $h);
  if (a === hd) {
    const node = doc.nodeAt(a);
    if (node && node.isAtom && NodeSelection.isSelectable(node)) return NodeSelection.create(doc, a);
  }
  return Selection.near($h, 1);
}

/**
 * The marks that are not inclusive (a link) which every inline node of `from..to` (in one textblock) carries but
 * `insertText` over that range would drop (`marksAcross`: the text after `to` lacks them).
 */
function marksLostOverRange(doc: PMNode, from: number, to: number): readonly Mark[] {
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if (!$from.sameParent($to) || !$from.parent.inlineContent) return [];
  const across = $from.marksAcross($to) ?? [];
  let lost = (doc.nodeAt(from)?.marks ?? []).filter((m) => m.type.spec.inclusive === false && !m.isInSet(across));
  doc.nodesBetween(from, to, (n) => {
    if (n.isInline) lost = lost.filter((m) => m.isInSet(n.marks));
    return !n.isInline;
  });
  return lost;
}

/** `$pos` is in a table cell (a header or body cell), which holds one line of inline content. */
function inCell($pos: ResolvedPos): boolean {
  const role = $pos.parent.type.spec.tableRole as string | undefined;
  return role === 'cell' || role === 'header_cell';
}

/**
 * Does `slice` hold table rows or cells (cells copied in the editor, a pasted HTML table) that prosemirror-tables pastes
 * cell by cell? Its own test (`pastedCells`): a slice open on both sides, or a table, is unwrapped while it holds one
 * node; then the first node is a row or a cell.
 */
function tableCells(slice: Slice): boolean {
  let { content, openStart, openEnd } = slice;
  while (content.childCount === 1 && ((openStart > 0 && openEnd > 0) || content.firstChild!.type.spec.tableRole === 'table')) {
    openStart--;
    openEnd--;
    content = content.firstChild!.content;
  }
  const role = content.firstChild?.type.spec.tableRole as string | undefined;
  return role === 'row' || role === 'cell' || role === 'header_cell';
}

/**
 * Backspace at a textblock's start (`dir` -1) or Delete at its end (1) next to an atom block, where ProseMirror deletes
 * that block at once. The front matter (read-only here, edited by the properties form, FR-EDIT-13) is never deleted
 * this way: an empty textblock next to it goes instead. A raw block (HTML, a link definition, a comment, FR-EDIT-14) is
 * selected first, so the next press deletes it; from an empty textblock next to it ProseMirror already does that.
 * Delete at the end of a list's last item or a quote's last block reaches the raw block after that list or quote
 * (ProseMirror's cut, `findCutAfter`), where ProseMirror would wrap it into a new item or into the quote: it is selected
 * there too. Backspace across a container's start lifts the block out of it and never touches the block before it.
 *
 * A GitHub alert is a top-level block (GitHub shows one only there; in a list item or a quote `> [!TIP]` is a plain
 * quote with that text), so it is never wrapped into the list or quote before it either: Delete at the end of that
 * list's last item or quote's last block selects the alert first, as it does a raw block there, so the next press
 * deletes it; Backspace at the start of the alert's first block lifts that block out of the alert, as it does after
 * a paragraph, and never touches the block before it.
 */
function keepAtomBlock(dir: -1 | 1): Command {
  return (state, dispatch) => {
    const $c = state.selection instanceof TextSelection ? state.selection.$cursor : null;
    if (!$c || $c.depth === 0 || $c.parentOffset !== (dir < 0 ? 0 : $c.parent.content.size)) return false;
    if (dir < 0 && $c.depth >= 2 && $c.node(-1).type.name === NODE.alert && $c.index(-1) === 0 && $c.index(-2) > 0) {
      const range = $c.blockRange();
      const target = range && liftTarget(range);
      if (target === null || target === undefined) return false;
      if (dispatch) dispatch(state.tr.lift(range!, target).scrollIntoView());
      return true;
    }
    const parent = $c.node(-1);
    const index = $c.index(-1) + dir;
    let across = index >= 0 && index < parent.childCount ? parent.child(index) : null;
    let after = dir > 0 ? $c.after() : -1;
    // Forward: the first ancestor with a node after it, as joinForward cuts (not out of isolating nodes such as cells).
    let direct = true;
    if (dir > 0 && !across && !$c.parent.type.spec.isolating && !parent.type.spec.isolating) {
      for (let d = $c.depth - 2; d >= 0; d--) {
        const node = $c.node(d);
        if ($c.index(d) + 1 < node.childCount) {
          across = node.child($c.index(d) + 1);
          after = $c.after(d + 1);
          direct = false;
          break;
        }
        if (node.type.spec.isolating) break;
      }
    }
    const empty = $c.parent.content.size === 0;
    if (across?.type.name === NODE.frontMatter) {
      if (empty && parent.childCount > 2 && dispatch) {
        const tr = state.tr.delete($c.before(), $c.after());
        dispatch(tr.setSelection(Selection.near(tr.doc.resolve($c.before()), 1)).scrollIntoView());
      }
      return true;
    }
    // An alert that Delete reaches, right after this block or after the list or quote it leaves (Backspace into one is
    // handled above): ProseMirror would lift its first block out of it, which ends an alert of one block. It is selected
    // first instead, and an empty block right before it goes.
    const alert = across?.type.name === NODE.alert && dir > 0;
    if (alert && empty && direct) {
      if (dispatch) {
        const tr = state.tr.delete($c.before(), $c.after());
        dispatch(tr.setSelection(Selection.near(tr.doc.resolve($c.before()), 1)).scrollIntoView());
      }
      return true;
    }
    if (!across || (!alert && (across.type.name !== NODE.rawBlock || (empty && direct)))) return false;
    if (dispatch) dispatch(state.tr.setSelection(NodeSelection.create(state.doc, dir < 0 ? $c.before() - across.nodeSize : after)).scrollIntoView());
    return true;
  };
}

function arrowIntoCode(dir: 'left' | 'right' | 'up' | 'down'): Command {
  return (state, dispatch, view) => {
    if (!(state.selection instanceof TextSelection) || !state.selection.empty || !view || !view.endOfTextblock(dir)) return false;
    const side = dir === 'left' || dir === 'up' ? -1 : 1;
    const $head = state.selection.$head;
    if ($head.depth === 0) return false;
    const next = Selection.near(state.doc.resolve(side > 0 ? $head.after() : $head.before()), side);
    if (next.$head && next.$head.parent.type.spec.code) {
      if (dispatch) dispatch(state.tr.setSelection(next));
      return true;
    }
    return false;
  };
}

const insertHardBreak: Command = (state, dispatch) => {
  const { $from } = state.selection;
  const parent = $from.parent;
  if (parent.type.spec.code || parent.type.spec.tableRole) return false;
  if (parent.type.name === NODE.heading) return false;
  const br = state.schema.nodes[NODE.hardBreak]!;
  if (dispatch) dispatch(state.tr.replaceSelectionWith(br.create()).scrollIntoView());
  return true;
};

/**
 * Mod-Enter on a selected node (a code block, rule or image; Esc from a code block selects it): an empty paragraph
 * below it (below the paragraph of a selected image) takes the caret, as Mod-Enter in a code block exits below it. The
 * hard break after it would replace the selected node. Where no paragraph can go (an image in a table cell), nothing
 * changes.
 */
const exitBelowSelected: Command = (state, dispatch) => {
  const sel = state.selection;
  if (!(sel instanceof NodeSelection)) return false;
  const $at = sel.node.isInline ? state.doc.resolve(sel.$from.after()) : sel.$to;
  const paragraph = state.schema.nodes[NODE.paragraph]!;
  if (!$at.parent.canReplaceWith($at.index(), $at.index(), paragraph)) return true;
  if (dispatch) {
    const tr = state.tr.insert($at.pos, paragraph.create());
    dispatch(tr.setSelection(TextSelection.create(tr.doc, $at.pos + 1)).scrollIntoView());
  }
  return true;
};

/** Enter on a paragraph holding only ```` ```lang ````: a code block (FR-EDIT-04). */
const fenceOnEnter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== NODE.paragraph) return false;
  const m = /^```([^\s`]*)$/.exec($from.parent.textContent);
  if (!m || $from.parentOffset !== $from.parent.content.size) return false;
  const lang = m[1] ?? '';
  const type = state.schema.nodes[lang === 'mermaid' ? NODE.mermaid : NODE.codeBlock]!;
  if (dispatch) {
    const start = $from.start();
    const tr = state.tr.delete(start, $from.end()).setBlockType(start, start, type, { info: lang });
    dispatch(tr.scrollIntoView());
  }
  return true;
};

/** Enter in a table cell: the cell below (a new row at the end). */
const tableEnter: Command = (state, dispatch) => {
  if (!isInTable(state) || state.selection instanceof CellSelection) return false;
  const $from = state.selection.$from;
  let cellDepth = -1;
  for (let d = $from.depth; d > 0; d--)
    if ($from.node(d).type.spec.tableRole === 'cell' || $from.node(d).type.spec.tableRole === 'header_cell') {
      cellDepth = d;
      break;
    }
  if (cellDepth < 0) return false;
  const rect = selectedRect(state);
  if (rect.bottom >= rect.map.height) {
    if (!dispatch) return true;
    const t = state.tr;
    addRowAfter(state, (tr) => {
      for (const step of tr.steps) t.step(step);
    });
    const r2 = selectedRect(state.apply(t));
    const cellPos = r2.tableStart + r2.map.positionAt(rect.bottom, rect.left, r2.table);
    t.setSelection(TextSelection.create(t.doc, cellPos + 1));
    dispatch(t.scrollIntoView());
    return true;
  }
  if (dispatch) {
    const cellPos = rect.tableStart + rect.map.positionAt(rect.bottom, rect.left, rect.table);
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, cellPos + 1)).scrollIntoView());
  }
  return true;
};

/** Tab in the last cell adds a row (FR-EDIT-06). */
const tableTab: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  if (goToNextCell(1)(state, dispatch)) return true;
  if (!dispatch) return true;
  const rect = selectedRect(state);
  const t = state.tr;
  addRowAfter(state, (tr) => {
    for (const step of tr.steps) t.step(step);
  });
  const after = state.apply(t);
  const r2 = selectedRect(after);
  const cellPos = r2.tableStart + r2.map.positionAt(rect.bottom, 0, r2.table);
  t.setSelection(TextSelection.create(t.doc, cellPos + 1));
  dispatch(t.scrollIntoView());
  return true;
};

/** Enter on a selected code/raw/math/image node goes into its editor (FR-EDIT-18); a waiting remote image loads. */
function enterNodeView(viewOf: (pos: number) => unknown, ctx: EditorContext): Command {
  return (state, _dispatch, view) => {
    const sel = state.selection;
    if (!(sel instanceof NodeSelection) || !view) return false;
    const nv = viewOf(sel.from);
    if (nv instanceof CodeBlockView) {
      nv.enter();
      return true;
    }
    if (nv instanceof RawBlockView) {
      nv.edit();
      return true;
    }
    // An image from another website waiting behind its placeholder ("Press to load", Q-28): Enter loads it. Loading
    // changes nothing in the page, so it works read-only too.
    if (nv instanceof ImageView && nv.loadRemote()) return true;
    if (ctx.readOnly()) return false;
    if (sel.node.type.name === NODE.mathInline) {
      ctx.openMathPopover(view, sel.from);
      return true;
    }
    if (nv instanceof ImageView) {
      ctx.openAltText(view, sel.from);
      return true;
    }
    return false;
  };
}

function bridgeTr(state: EditorState): Transaction {
  return state.tr.setMeta(BRIDGE_META, true).setMeta('addToHistory', false);
}

/**
 * A state whose document IS `doc` (same node identity): `syncTransaction` builds an equal document, but the next
 * `applyTransaction` must start from the projection's own nodes (md-bridge pairs blocks by identity).
 */
function withDoc(state: EditorState, doc: PMNode): EditorState {
  const s = Object.create(Object.getPrototypeOf(state) as object) as EditorState;
  Object.assign(s, state);
  let selection: Selection;
  try {
    selection = Selection.fromJSON(doc, state.selection.toJSON());
  } catch {
    selection = Selection.near(doc.resolve(Math.min(state.selection.head, doc.content.size)));
  }
  (s as { doc: PMNode }).doc = doc;
  (s as { selection: Selection }).selection = selection;
  return s;
}

/**
 * Applies the minimal transaction from `state.doc` to `doc` and adopts `doc` itself. `via`: the transactions that
 * map positions from `state.doc` into `doc` (`null` when the state had to be rebuilt: they do not map).
 */
function adoptProjection(
  state: EditorState,
  doc: PMNode,
  select?: (doc: PMNode) => Selection | null,
): { state: EditorState; via: readonly Transaction[] | null } {
  if (state.doc === doc) return { state, via: [] };
  const sync = syncTransaction(state, doc);
  if (sync && select) {
    const sel = select(sync.doc);
    if (sel) sync.setSelection(sel);
  }
  const next = sync ? state.apply(sync) : state;
  const via = sync ? [sync] : [];
  if (next.doc === doc) return { state: next, via };
  if (next.doc.eq(doc)) return { state: withDoc(next, doc), via };
  const selection = Selection.near(doc.resolve(Math.min(state.selection.head, doc.content.size)));
  return { state: EditorState.create({ doc, plugins: state.plugins, selection }), via: null };
}

export class Wysiwyg {
  readonly view: EditorView;
  /** The printer runs (canonical changes from this view are queued, not re-projected). */
  printing = false;
  #plainNext = false;
  /** The `composition` meta of the last IME change printed, so a new composition starts its own undo step (FR-EDIT-15). */
  #composition: unknown = undefined;
  /**
   * Where files still being written go in this view's document (FR-EDIT-12, D-36; the targets themselves are the page
   * document's, see {@link pendingFiles}). Only while there are any, a transaction moves them (nothing per keystroke
   * otherwise).
   */
  readonly #places = new Map<FileTarget, FilePlace>();
  /** `PendingFiles.landings` the places are from: a file this view did not land since drops them. */
  #placesAt = 0;
  /**
   * Set while {@link #landInView} dispatches the transaction that puts a written file in: {@link #moveTargets} takes
   * the places {@link landFile} computed for that transaction (`next`) instead of mapping the old ones through it, and
   * sets every target's offsets from them.
   */
  #landing: { readonly tr: Transaction; readonly next: ReadonlyMap<FileTarget, FilePlace> } | null = null;
  readonly #nodeViewOf = new Map<Node, unknown>();
  readonly #label: string;
  readonly #lang: string | undefined;

  constructor(
    private readonly ctx: EditorContext,
    mount: HTMLElement,
    private readonly hooks: WysiwygHooks,
    o: { spellcheck: boolean; lang?: string; label: string },
  ) {
    this.#label = o.label;
    this.#lang = o.lang;
    const doc = ctx.doc;
    const proj = doc.projection;
    const sel = doc.selection;
    const state = EditorState.create({
      doc: proj.doc,
      selection: selectionAt(proj.doc, proj, sel.anchor, sel.head),
      plugins: this.#plugins(),
    });
    const views = nodeViews(ctx);
    const tracked: typeof views = {};
    for (const [name, make] of Object.entries(views)) {
      tracked[name] = (node, view, getPos, decos, inner) => {
        const nv = make(node, view, getPos, decos, inner);
        this.#nodeViewOf.set(nv.dom!, nv);
        const destroy = nv.destroy?.bind(nv);
        nv.destroy = () => {
          this.#nodeViewOf.delete(nv.dom!);
          destroy?.();
        };
        return nv;
      };
    }
    this.view = new EditorView(
      { mount },
      {
        state,
        nodeViews: tracked,
        editable: () => !ctx.readOnly(),
        attributes: this.#attributes(o.spellcheck),
        dispatchTransaction: (tr) => this.dispatch(tr),
        handleTextInput: (view, from, to, text) => this.#textInput(view, from, to, text),
        handlePaste: (view, event, slice) => this.#paste(view, event, slice),
        handleDrop: (view, event, _slice, moved) => this.#drop(view, event as DragEvent, moved),
        transformPasted: (slice) => stripBlockIds(slice),
        clipboardTextParser: (text, $context) => this.#plainSlice(text, $context),
        handleClickOn: (view, _pos, node, nodePos, event) => {
          if (node.type.name === NODE.image && event.detail === 1) {
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, nodePos)));
            return true;
          }
          return false;
        },
        handleClick: (view, pos, event) => this.#click(view, pos, event),
        handleDOMEvents: {
          beforeinput: (_view, e) => {
            const ie = e as InputEvent;
            if (ie.inputType === 'historyUndo' || ie.inputType === 'historyRedo') {
              e.preventDefault();
              if (ie.inputType === 'historyUndo') ctx.undo();
              else ctx.redo();
              return true;
            }
            return false;
          },
          keydown: (view, e) => {
            const ke = e as KeyboardEvent;
            // Chrome reports caret moves (click, End) with an async `selectionchange`; a key pressed right after a
            // click must not run a command on the old selection. `flush` reads the DOM selection now.
            if (!ke.isComposing && ke.keyCode !== 229) (view as unknown as { domObserver?: { flush(): void } }).domObserver?.flush();
            if ((ke.key === 'V' || ke.key === 'v') && ke.shiftKey && (ke.ctrlKey || ke.metaKey)) this.#plainNext = true;
            return false;
          },
          focus: () => {
            hooks.onFocusChange(true);
            return false;
          },
          blur: () => {
            hooks.onFocusChange(false);
            return false;
          },
          mousemove: (_view, e) => {
            hooks.onPointerMove(e as MouseEvent);
            return false;
          },
        },
      },
    );
  }

  #attributes(spellcheck: boolean): Record<string, string> {
    return {
      class: 'ge-ed-prose',
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': this.#label,
      spellcheck: spellcheck ? 'true' : 'false',
      ...(this.#lang ? { lang: this.#lang } : {}),
    };
  }

  /** The browser's spellchecker on the editing surface (live; nested code editors never spellcheck). */
  setSpellcheck(on: boolean): void {
    this.view.setProps({ attributes: this.#attributes(on) });
  }

  /** Node view instance whose DOM is the node at `pos` (Enter-to-edit, keyboard resize). */
  nodeViewAt(pos: number): unknown {
    const dom = this.view.nodeDOM(pos);
    return dom ? this.#nodeViewOf.get(dom) : undefined;
  }

  #plugins() {
    const ctx = this.ctx;
    const hooks = this.hooks;
    const schema = ctx.doc.schema;
    const viewOf = (pos: number) => this.nodeViewAt(pos);
    const keys: Record<string, Command> = {
      'Mod-z': () => ctx.undo(),
      'Mod-y': () => ctx.redo(),
      'Shift-Mod-z': () => ctx.redo(),
      'Mod-b': toggleMark('bold'),
      'Mod-i': toggleMark('italic'),
      'Mod-e': toggleMark('code'),
      'Mod-Shift-x': toggleMark('strike'),
      'Mod-k': () => (hooks.openLinkPicker(), true),
      'Mod-f': () => (hooks.openFind(false), true),
      'Mod-h': () => (hooks.openFind(true), true),
      'Alt-F10': () => (hooks.focusToolbar(), true),
      'Mod-Alt-0': setBlockType('paragraph'),
      'Mod-Alt-1': setBlockType('heading1'),
      'Mod-Alt-2': setBlockType('heading2'),
      'Mod-Alt-3': setBlockType('heading3'),
      'Mod-Shift-7': setBlockType('orderedList'),
      'Mod-Shift-8': setBlockType('bulletList'),
      'Mod-Shift-9': setBlockType('taskList'),
      'Mod-Shift-.': setBlockType('quote'),
      'Alt-ArrowUp': moveCurrentBlock(-1),
      'Alt-ArrowDown': moveCurrentBlock(1),
      'Shift-Enter': insertHardBreak,
      Enter: chainCommands(enterNodeView(viewOf, ctx), fenceOnEnter, tableEnter, splitListItem, liftEmptyItem),
      'Mod-Enter': chainCommands(exitCode, exitBelowSelected, toggleTask, insertHardBreak),
      Tab: chainCommands(tableTab, sinkListItem),
      'Shift-Tab': chainCommands(goToNextCell(-1), liftListItem),
      Backspace: chainCommands(undoInputRule, liftItemAtStart, deleteEmptyAfterList, keepAtomBlock(-1)),
      ArrowLeft: arrowIntoCode('left'),
      ArrowRight: arrowIntoCode('right'),
      ArrowUp: arrowIntoCode('up'),
      ArrowDown: arrowIntoCode('down'),
      'Alt-Shift-ArrowRight': (state) => this.#resizeImage(state, 1.1),
      'Alt-Shift-ArrowLeft': (state) => this.#resizeImage(state, 1 / 1.1),
      // Problems (FR-CHECK-06): next / previous with the card, the card of the problem at the cursor, close it.
      F8: () => ctx.problemKey('next'),
      'Shift-F8': () => ctx.problemKey('previous'),
      'Mod-.': () => ctx.problemKey('open'),
      Escape: () => ctx.problemKey('close'),
    };
    // The other keys ProseMirror deletes with (Delete, Mod-Backspace, Ctrl-H on macOS, ...) keep atom blocks too.
    for (const [key, cmd] of Object.entries(baseKeymap)) {
      const dir = cmd === pcBaseKeymap['Backspace'] ? -1 : cmd === pcBaseKeymap['Delete'] ? 1 : 0;
      if (dir && !keys[key]) keys[key] = keepAtomBlock(dir);
    }
    return [
      slashPlugin({ onKey: (s, key) => hooks.onSlashKey(s, key) }),
      buildInputRules(schema),
      keymap(keys),
      keymap(baseKeymap),
      tableEditing({ allowTableNodeSelection: true }),
      search(),
      ...problemsPlugins(ctx.problems, () => ctx.doc.projection),
      changeMarksPlugin(ctx.changeMarks, () => ctx.doc.projection, ctx.layer),
      dropCursor({ color: 'var(--ge-ink, #0a0a0a)', width: 2 }),
      gapCursor(),
      uniqueBlockIds(),
      gfmTables(),
      autolinkTargets(),
      listSplitPlugin(),
    ];
  }

  /**
   * Rebuilds the change marks from the store (FR-AI-27, D-36). `touched`: only an edit touched a mark, so the bars
   * are rebuilt only when a change of the block structure may have moved them (typing inside a marked block does not).
   */
  refreshChangeMarks(touched = false): void {
    if (this.printing || (touched && changeMarksExact(this.view.state))) return;
    this.view.dispatch(changeMarksMeta(this.view.state.tr));
  }

  #resizeImage(state: EditorState, factor: number): boolean {
    const sel = state.selection;
    if (!(sel instanceof NodeSelection)) return false;
    const nv = this.nodeViewAt(sel.from);
    if (!(nv instanceof ImageView)) return false;
    const w = nv.currentWidth();
    if (w > 0) nv.resizeTo(w * factor);
    return true;
  }

  /** The dispatch bridge: ProseMirror transaction → printer → canonical ChangeSet (and corrections back). */
  dispatch(tr: Transaction): void {
    const view = this.view;
    const prev = view.state;
    let state: EditorState;
    let applied: readonly Transaction[];
    try {
      ({ state, transactions: applied } = prev.applyTransaction(tr));
    } catch (err) {
      this.hooks.onError(err);
      return;
    }
    // How positions after `applied` map into the document the view takes (`null`: they do not, the edit was dropped).
    let adopted: readonly Transaction[] | null = [];
    // The canonical edits this view's change was printed as and the text before them (`null`: not printed here).
    let printed: PrintedChange | null = null;
    const canonical = this.ctx.doc;
    if (state.doc !== prev.doc && !tr.getMeta(BRIDGE_META)) {
      this.printing = true;
      try {
        if (canonical.projection.doc !== prev.doc) {
          // The view fell behind the canonical text (should not happen): adopt it and drop this edit.
          state = adoptProjection(prev, canonical.projection.doc).state;
          adopted = null;
        } else {
          const before = canonical.text;
          const userEvent = userEventFor(tr, this.#composition);
          const composition: unknown = tr.getMeta('composition');
          if (composition !== undefined) this.#composition = composition;
          const result = canonical.applyTransaction(prev.doc, state.doc, { userEvent });
          printed = { edits: result.edits, before };
          if (result.projection.doc !== state.doc) {
            // A correction replaces whole top-level blocks, and mapping through that puts the caret at their end: it
            // goes back to the offset it was printed at, so the next keystrokes land where the user is typing (Q-09).
            const sel = state.selection;
            const anchor = result.corrective && sel instanceof TextSelection ? result.offsetOfAfter(sel.anchor) : null;
            const head = result.corrective && sel instanceof TextSelection ? result.offsetOfAfter(sel.head) : null;
            const fixed = result.projection.doc;
            const kept =
              result.corrective && sel instanceof TextSelection && sameShapeAt(state.doc, fixed, sel.anchor) && sameShapeAt(state.doc, fixed, sel.head);
            const select = kept
              ? (doc: PMNode) => TextSelection.create(doc, sel.anchor, sel.head)
              : anchor !== null && head !== null
                ? (doc: PMNode) => selectionAt(doc, result.projection, anchor, head)
                : undefined;
            ({ state, via: adopted } = adoptProjection(state, result.projection.doc, select));
            if (result.corrective) this.hooks.onCorrection(result.reprojected);
          }
        }
      } catch (err) {
        this.hooks.onError(err);
        state = adoptProjection(prev, canonical.projection.doc).state;
        adopted = null;
      } finally {
        this.printing = false;
      }
    } else if (state.doc !== prev.doc) {
      // A bridge transaction (sync after undo, Source edits): keep the projection's node identity.
      const p = canonical.projection.doc;
      if (p !== state.doc && p.eq(state.doc)) state = withDoc(state, p);
    }
    view.updateState(state);
    if ((this.#places.size || this.#landing) && state.doc !== prev.doc) this.#moveTargets(applied, adopted, printed, state.doc);
    if (state.doc !== prev.doc || !state.selection.eq(prev.selection)) this.#mirrorSelection(state);
    this.hooks.flushChanges();
    this.hooks.onUpdate(prev, tr);
  }

  #mirrorSelection(state: EditorState): void {
    const canonical = this.ctx.doc;
    const p = canonical.projection;
    if (p.doc !== state.doc) return;
    const sel = state.selection;
    const anchor = safeToOffset(p, sel.anchor);
    const head = safeToOffset(p, sel.head);
    const cur = canonical.selection;
    if (cur.anchor !== anchor || cur.head !== head) canonical.setSelection(anchor, head);
  }

  /**
   * Moves this view's places of files being written through the transactions a dispatch applied, then through the
   * ones that adopted the printed projection (`adopted`, re-projections: see `mapPlace`; `null`: the edit was dropped,
   * no position maps). After this view's own printed change (`printed`) a target's canonical offsets are taken from
   * its place again where that change may have moved them elsewhere than mapping did: a step changed the place's
   * textblock or the place, or the printer could have made its edit at the offsets instead ({@link printedZones}).
   * Elsewhere the offsets the change moved are exact, so a keystroke costs O(places × steps) and converts no place away
   * from it, also in a long list or table (D-36). The transaction of a landing ({@link #landing}) sets every target's
   * offsets.
   */
  #moveTargets(applied: readonly Transaction[], adopted: readonly Transaction[] | null, printed: PrintedChange | null, doc: PMNode): void {
    const pending = pendingFiles(this.ctx.doc);
    const places = this.#placesIn(pending);
    const landing = this.#landing;
    const isLanding = landing !== null && landing.tr === applied[0];
    const trs = adopted ? [...(isLanding ? applied.slice(1) : applied), ...adopted] : null;
    const p = this.ctx.doc.projection;
    const zones = printed && p.doc === doc ? printedZones(printed.edits, printed.before, this.ctx.doc.text) : null;
    for (const [t, place] of isLanding ? landing.next : places) {
      const moved = trs && pending.targets.has(t) ? mapPlaceThrough(place, trs) : null;
      if (!moved) {
        places.delete(t);
        continue;
      }
      places.set(t, moved.place);
      if (zones && (isLanding || moved.touched || inZones(t.at, zones))) t.at = placeToOffsets(doc, p, moved.place);
    }
  }

  /** This view's places, without those from before a file this view did not land (see `PendingFiles.landings`). */
  #placesIn(pending: PendingFiles): Map<FileTarget, FilePlace> {
    if (this.#placesAt !== pending.landings) {
      this.#places.clear();
      this.#placesAt = pending.landings;
    }
    return this.#places;
  }

  /** Adopts the canonical projection (after undo/redo, Source edits, reloads); optionally its selection too. */
  syncFromCanonical(o: { selection?: boolean; scroll?: boolean } = {}): void {
    const canonical = this.ctx.doc;
    const proj = canonical.projection;
    const state = this.view.state;
    const tr = syncTransaction(state, proj.doc) ?? bridgeTr(state);
    // Not the user's typing in the paragraph a list split left: Backspace there no longer joins the parts.
    if (tr.docChanged) dropListSplit(tr);
    if (o.selection) {
      const { anchor, head } = canonical.selection;
      try {
        tr.setSelection(selectionAt(tr.doc, proj, anchor, head));
      } catch {
        /* keep the mapped selection */
      }
    }
    if (o.scroll) tr.scrollIntoView();
    if (tr.docChanged || o.selection) this.dispatch(tr);
  }

  /** Puts the caret/selection at canonical offsets. */
  setSelectionOffsets(anchor: number, head: number, scroll = false): void {
    const p = this.ctx.doc.projection;
    if (p.doc !== this.view.state.doc) this.syncFromCanonical();
    const tr = this.view.state.tr.setSelection(selectionAt(this.view.state.doc, p, anchor, head)).setMeta(BRIDGE_META, true);
    if (scroll) tr.scrollIntoView();
    this.dispatch(tr);
  }

  /**
   * Selects what shows the canonical range `[from, to)` and scrolls it into view (problem navigation): the shown text
   * (a link destination selects the link text), the exact range inside a code block, else the node.
   */
  selectProblem(from: number, to: number): void {
    const p = this.ctx.doc.projection;
    if (p.doc !== this.view.state.doc) this.syncFromCanonical();
    const doc = this.view.state.doc;
    let sel: Selection;
    try {
      const r = offsetRangeToPm(p, from, to);
      const node = r.node ? doc.nodeAt(r.from) : null;
      if (node && node.type.spec.code) sel = selectionAt(doc, p, from, to);
      else if (node && NodeSelection.isSelectable(node)) sel = NodeSelection.create(doc, r.from);
      else if (!r.node && r.from < r.to) sel = TextSelection.between(doc.resolve(r.from), doc.resolve(r.to));
      else sel = selectionAt(doc, p, from, to);
    } catch {
      sel = selectionAt(doc, p, from, to);
    }
    this.dispatch(this.view.state.tr.setSelection(sel).scrollIntoView().setMeta(BRIDGE_META, true));
  }

  /** Store version the problem decorations reflect. */
  problemsVersion(): number {
    return problemsKey.getState(this.view.state)?.version ?? -1;
  }

  offsetAt(pos: number): number {
    return safeToOffset(this.ctx.doc.projection, pos);
  }

  posAt(offset: number): number {
    return safeToPm(this.ctx.doc.projection, offset);
  }

  setReadOnly(ro: boolean): void {
    this.view.setProps({ editable: () => !ro });
    setNestedReadOnly(this.view, ro);
  }

  // ---------------------------------------------------------------------------------------------- input handlers

  #textInput(view: EditorView, from: number, to: number, text: string): boolean {
    if (text === '/' && from === to && slashAllowed(view.state) && !getSlash(view.state)) {
      const tr = view.state.tr.insertText('/', from, to);
      slashMeta(tr, { open: from });
      view.dispatch(tr);
      return true;
    }
    // The first character typed over a selection replaces it through `insertText`, whose `marksAcross` drops a mark
    // that is not inclusive (a link) when the text after the selection lacks it: typing over a link's whole text, or
    // its end, removed the link (a reference link left its definition unused). A mark every selected character carries
    // stays on the typed text, as find and replace keeps it (FR-EDIT-10, FR-EDIT-02), and on what is typed right after
    // it (stored marks: the caret is at the link's end, where a link does not grow), until the caret moves.
    const stored = view.state.storedMarks;
    const lost = from < to && !stored ? marksLostOverRange(view.state.doc, from, to) : [];
    if (lost.length > 0) {
      const tr = view.state.tr.insertText(text, from, to);
      for (const m of lost) tr.addMark(from, from + text.length, m);
      view.dispatch(tr.setStoredMarks(tr.doc.nodeAt(from)?.marks ?? lost));
      return true;
    }
    if (from === to && stored?.some((m) => m.type.spec.inclusive === false)) {
      view.dispatch(view.state.tr.insertText(text, from, to).setStoredMarks(stored));
      return true;
    }
    return false;
  }

  #click(view: EditorView, pos: number, event: MouseEvent): boolean {
    if (!(event.ctrlKey || event.metaKey)) return false;
    const $pos = view.state.doc.resolve(pos);
    const link = view.state.schema.marks['link']!;
    const mark = link.isInSet($pos.marks()) ?? link.isInSet($pos.nodeAfter?.marks ?? []);
    if (!mark) return false;
    this.ctx.emit({ type: 'navigate', href: String(mark.attrs['href'] ?? '') });
    return true;
  }

  #plainSlice(text: string, $context: ResolvedPos): Slice {
    const schema = this.view.state.schema;
    if ($context.parent.type.spec.code) return new Slice(Fragment.from(schema.text(text.replace(/\r\n?/g, '\n'))), 0, 0);
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (inCell($context)) {
      const line = lines
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ');
      return line ? new Slice(Fragment.from(schema.text(line)), 0, 0) : Slice.empty;
    }
    const paras = lines.map((l) => schema.nodes[NODE.paragraph]!.create(null, l ? schema.text(l) : null));
    return new Slice(Fragment.from(paras), 1, 1);
  }

  /** A paste. `parsed`: ProseMirror's slice of the clipboard (used for its own copies and pasted HTML tables). */
  #paste(view: EditorView, event: ClipboardEvent, parsed: Slice | null): boolean {
    const plainOnly = this.#plainNext;
    this.#plainNext = false;
    const data = event.clipboardData;
    if (!data || this.ctx.readOnly()) return false;
    const state = view.state;
    const inCode = state.selection.$from.parent.type.spec.code === true;
    // Files (screenshots, attachments): through the asset strategy (FR-EDIT-12).
    const files = Array.from(data.files ?? []);
    if (files.length && !inCode) {
      event.preventDefault();
      void this.#insertFiles(files, true);
      return true;
    }
    const html = data.getData('text/html') || null;
    const plain = data.getData('text/plain') || null;
    if (inCode) return false; // plain text into the nested editor / code block (default)
    if (plainOnly) {
      if (plain === null) return false;
      view.dispatch(view.state.tr.replaceSelection(this.#plainSlice(plain, state.selection.$from)).scrollIntoView().setMeta('uiEvent', 'paste'));
      return true;
    }
    // A URL pasted over selected text makes a link (FR-EDIT-10).
    const trimmed = (plain ?? '').trim();
    if (!state.selection.empty && URL_RE.test(trimmed) && state.selection.$from.parent.inlineContent && state.selection.$from.sameParent(state.selection.$to)) {
      const link = state.schema.marks['link']!.create({ href: trimmed, title: null, kind: null, ref: null });
      view.dispatch(state.tr.addMark(state.selection.from, state.selection.to, link).setMeta('uiEvent', 'paste'));
      return true;
    }
    // Our own copies: ProseMirror's slice (ids stripped by transformPasted). Spreadsheet cells into an existing table:
    // prosemirror-tables pastes cell by cell. In a cell, anything else in that slice (paragraphs or a list copied here,
    // a table with other blocks) goes in as one line: ProseMirror's own paste would split the table (FR-EDIT-06).
    if ((html && /data-pm-slice/.test(html)) || (isInTable(state) && html && /<table[\s>]/i.test(html))) {
      if (!parsed?.size || !(state.selection instanceof TextSelection) || !inCell(state.selection.$from) || tableCells(parsed)) return false;
      event.preventDefault();
      const line = new Slice(Fragment.from(inlineOf(parsed.content, state.schema)), 0, 0);
      view.dispatch(state.tr.replaceSelection(line).scrollIntoView().setMeta('uiEvent', 'paste'));
      return true;
    }
    let slice: Slice | null = null;
    try {
      if (plain && looksLikeMarkdown(plain) && (!html || !htmlHasStructure(html))) slice = markdownToSlice(plain, state.schema);
      else if (html) slice = mdastToSlice(clipboardToMdast({ html, plain }), state.schema);
      else if (plain && /\t/.test(plain) && plain.includes('\n')) slice = mdastToSlice(clipboardToMdast({ html: null, plain }), state.schema);
    } catch (err) {
      this.hooks.onError(err);
      slice = null;
    }
    if (!slice || slice.size === 0) return false;
    event.preventDefault();
    let pasted = stripBlockIds(slice, { styles: true });
    if (inCell(state.selection.$from)) {
      // A table (TSV, Markdown) fills the cells from the caret, as an HTML table does; anything else goes into the cell
      // as one line: a cell holds inline content only, so a block would split the table in two (FR-EDIT-06).
      if (pasted.content.childCount === 1 && pasted.content.firstChild!.type.spec.tableRole === 'table' && pasteCells(view, event, pasted)) return true;
      pasted = new Slice(Fragment.from(inlineOf(pasted.content, state.schema)), 0, 0);
    }
    view.dispatch(view.state.tr.replaceSelection(pasted).scrollIntoView().setMeta('uiEvent', 'paste'));
    return true;
  }

  #drop(view: EditorView, event: DragEvent, moved: boolean): boolean {
    if (moved || this.ctx.readOnly()) return false;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length) return false;
    event.preventDefault();
    const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
    if (at) view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(at.pos))));
    void this.#insertFiles(files, false);
    return true;
  }

  /**
   * Stores files through the host and inserts the Markdown it returns (FR-EDIT-12) where they were pasted or dropped:
   * the selection at that moment, kept as a {@link FileTarget} while the files are written (D-36; the rules and limits
   * are in `file-places.ts`). Each file goes after the one before: through this view as a paste while it is shown,
   * else straight into the canonical text (Source shown, the editor destroyed while the page stays open).
   */
  async #insertFiles(files: readonly File[], pasted: boolean): Promise<void> {
    const pending = pendingFiles(this.ctx.doc);
    const target = this.#addTarget(pending);
    try {
      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const { markdown } = await this.ctx.host.insertAsset({
            name: file.name || 'pasted-image.png',
            bytes,
            mime: file.type || 'application/octet-stream',
            pasted,
          });
          this.#land(markdown, target);
        } catch (err) {
          this.hooks.onError(err);
        }
      }
    } finally {
      pending.delete(target);
      this.#places.delete(target);
    }
  }

  /** The target of a paste or drop: the view's selection (the canonical one while the view is not shown). */
  #addTarget(pending: PendingFiles): FileTarget {
    const state = this.view.state;
    const p = this.ctx.doc.projection;
    if (this.hooks.shown() && p.doc === state.doc) {
      const place = placeOfSelection(state.selection);
      const target = pending.add(placeToOffsets(state.doc, p, place));
      this.#placesIn(pending).set(target, place);
      return target;
    }
    const { anchor, head } = this.ctx.doc.selection;
    return pending.add({ from: Math.min(anchor, head), to: Math.max(anchor, head), block: false });
  }

  /** Puts a written file's Markdown at `target`: through the view while it is shown and current, else into the text. */
  #land(markdown: string, target: FileTarget): void {
    if (!this.hooks.shown() || !this.#landInView(markdown, target)) landInText(this.ctx.doc, markdown, target);
  }

  /** Lands through the view (a paste transaction); `false` when the view cannot show the canonical text. */
  #landInView(markdown: string, target: FileTarget): boolean {
    const view = this.view;
    if (this.ctx.doc.projection.doc !== view.state.doc) this.syncFromCanonical();
    const state = view.state;
    const p = this.ctx.doc.projection;
    if (p.doc !== state.doc) return false;
    const slice = markdownToSlice(markdown, state.schema);
    if (slice.size === 0) return true;
    const pending = pendingFiles(this.ctx.doc);
    const viewPlaces = this.#placesIn(pending);
    const { tr, next } = landFile(state, slice, target, placesOf(pending, state.doc, p, viewPlaces), true);
    this.#landing = { tr, next };
    try {
      pending.land(target, () => view.dispatch(tr));
    } finally {
      this.#landing = null;
    }
    return true;
  }

  insertMarkdown(markdown: string): boolean {
    const view = this.view;
    const slice = markdownToSlice(markdown, view.state.schema);
    if (slice.size === 0) return false;
    view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta('uiEvent', 'paste'));
    return true;
  }

  insertFiles(files: readonly File[]): Promise<void> {
    return this.#insertFiles(files, false);
  }

  destroy(): void {
    this.view.destroy();
  }
}
