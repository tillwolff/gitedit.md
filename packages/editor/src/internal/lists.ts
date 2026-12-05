import { Fragment, NodeRange, Slice, type Attrs, type Node as PMNode, type NodeType, type ResolvedPos } from 'prosemirror-model';
import { liftEmptyBlock } from 'prosemirror-commands';
import { Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { ReplaceAroundStep, canJoin, canSplit, findWrapping, liftTarget } from 'prosemirror-transform';
import { BLOCK_ID_ATTR, BRIDGE_META, NODE } from '@gitedit/md-bridge';

/**
 * List commands for the md-bridge schema (lists hold `list_item | task_item`). Adapted from
 * `prosemirror-schema-list` (MIT), which is not a dependency of this package: item checks accept both item types,
 * and split/sunk nodes never copy a `blockId` (a copied id would alias the original record, FR-EDIT-02).
 */

export function isItem(type: NodeType): boolean {
  return type.name === NODE.listItem || type.name === NODE.taskItem;
}

export function isList(type: NodeType): boolean {
  return type.name === NODE.bulletList || type.name === NODE.orderedList;
}

function freshAttrs(node: PMNode, extra: Attrs = {}): Attrs {
  return { ...node.attrs, [BLOCK_ID_ATTR]: null, ...extra };
}

/**
 * The rest of an ordered list split off behind `before` items (a lift out of the middle) continues their numbering,
 * so its items keep the numbers they had (FR-EDIT-02).
 */
function restAttrs(list: PMNode, before: number): Attrs {
  return list.type.name === NODE.orderedList ? { start: ((list.attrs['start'] as number | null) ?? 1) + before } : {};
}

/**
 * Checks or unchecks the task the selection starts in: its innermost list item, when that is a task and the selection
 * is not in a table inside it (Mod-Enter; FR-EDIT-18, FR-MD-01). In a plain sub-item of a task Mod-Enter breaks the
 * line instead.
 */
export const toggleTask: Command = (state, dispatch) => {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.spec.tableRole) return false;
    if (!isItem(node.type)) continue;
    if (node.type.name !== NODE.taskItem) return false;
    if (dispatch) dispatch(state.tr.setNodeMarkup($from.before(d), undefined, { ...node.attrs, checked: node.attrs['checked'] !== true }));
    return true;
  }
  return false;
};

/**
 * A list split by lifting an item out of its middle (Enter in an empty item, Shift-Tab, Backspace at an item's start):
 * the path (child indexes) of the paragraph left between the two parts, and the `tight` state of the list before the
 * split. Backspace in that paragraph once it is empty ({@link deleteEmptyAfterList}) joins those parts again, and no
 * other two lists (FR-EDIT-04).
 */
interface ListSplit {
  readonly path: readonly number[];
  readonly tight: Attrs;
}

const listSplitKey = new PluginKey<ListSplit | null>('gitedit-list-split');

function pathOf($pos: ResolvedPos): number[] {
  const path: number[] = [];
  for (let d = 0; d < $pos.depth; d++) path.push($pos.index(d));
  return path;
}

/** The node at `path` in `doc` and its position (`null`: there is none). */
function nodeAtPath(doc: PMNode, path: readonly number[]): { node: PMNode; pos: number } | null {
  let node = doc;
  let pos = -1;
  for (const i of path) {
    if (i >= node.childCount) return null;
    pos += 1;
    for (let k = 0; k < i; k++) pos += node.child(k).nodeSize;
    node = node.child(i);
  }
  return { node, pos };
}

/** Does `tr` change nothing but the content of the node at `pos` (in its start document)? */
function onlyInside(tr: Transaction, pos: number, node: PMNode): boolean {
  let from = pos + 1;
  let to = pos + 1 + node.content.size;
  for (const map of tr.mapping.maps) {
    let inside = true;
    map.forEach((start, end) => {
      if (start < from || end > to) inside = false;
    });
    if (!inside) return false;
    from = map.map(from, -1);
    to = map.map(to, 1);
  }
  return true;
}

/**
 * Notes the split of `list` by `tr` (an item lifted out of its middle) when it left a paragraph with the caret between
 * the two parts: Backspace there joins them again.
 */
function noteSplit(tr: Transaction, list: PMNode): void {
  const $p = tr.selection.$from;
  if ($p.depth === 0 || $p.parent.type.name !== NODE.paragraph) return;
  const around = $p.node(-1);
  const at = $p.index(-1);
  if (at === 0 || at + 1 >= around.childCount || around.child(at - 1).type !== list.type || around.child(at + 1).type !== list.type) return;
  const tight = { tight: list.attrs['tight'], forcedLoose: list.attrs['forcedLoose'], forcedTight: list.attrs['forcedTight'] };
  tr.setMeta(listSplitKey, { path: pathOf($p), tight });
}

/**
 * Keeps the {@link ListSplit} of the last Enter while the user only types in that paragraph (and deletes it again).
 * Corrections (bridge transactions, which keep the block structure) and the transactions appended to it leave it too;
 * any other change of the document drops it, also a sync to the canonical text ({@link dropListSplit}).
 */
export function listSplitPlugin(): Plugin {
  return new Plugin<ListSplit | null>({
    key: listSplitKey,
    state: {
      init: () => null,
      apply: (tr, value) => {
        const meta = tr.getMeta(listSplitKey) as ListSplit | null | undefined;
        if (meta !== undefined) return meta;
        if (!value || !tr.docChanged || tr.getMeta(BRIDGE_META) || tr.getMeta('appendedTransaction')) return value;
        const at = nodeAtPath(tr.before, value.path);
        return at && at.node.type.name === NODE.paragraph && onlyInside(tr, at.pos, at.node) ? value : null;
      },
    },
  });
}

/**
 * Drops the {@link ListSplit} with `tr`, a bridge transaction that adopts another canonical text (undo, redo, a Source
 * edit): the split it notes may be undone, and an empty line at the same place later is not the one it left.
 */
export function dropListSplit(tr: Transaction): Transaction {
  return tr.setMeta(listSplitKey, null);
}

/**
 * Enter on the empty last block of a list item lifts it out of the list (ProseMirror's `liftEmptyBlock`, which bails
 * out of {@link splitListItem}); the rest of an ordered list after it continues the numbering instead of restarting.
 */
export const liftEmptyItem: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.content.size > 0 || $from.depth < 3 || !isItem($from.node(-1).type) || !isList($from.node(-2).type)) return false;
  if ($from.indexAfter(-1) !== $from.node(-1).childCount) return false;
  if (!dispatch) return liftEmptyBlock(state);
  let lifted: Transaction | null = null;
  if (!liftEmptyBlock(state, (tr) => (lifted = tr))) return false;
  const tr: Transaction = lifted!;
  const list = $from.node(-2);
  const index = $from.index(-2);
  // A lone empty block takes its item along; else the item stays in front of the split with its other blocks.
  const before = $from.node(-1).childCount === 1 ? index : index + 1;
  const attrs = restAttrs(list, before);
  if (index + 1 < list.childCount && 'start' in attrs) {
    let at = $from.before(-2) + 1;
    for (let i = 0; i <= index; i++) at += list.child(i).nodeSize;
    const $rest = tr.doc.resolve(tr.mapping.map(at, 1));
    const rest = $rest.parent;
    if (rest.type === list.type && rest.attrs['start'] !== attrs['start'] && $rest.index() === 0)
      tr.setNodeMarkup($rest.before(), undefined, { ...rest.attrs, ...attrs });
  }
  if (index + 1 < list.childCount) noteSplit(tr, list);
  dispatch(tr);
  return true;
};

/** Wraps the selected blocks in a list of `listType` (items: `list_item`, or `task_item` when `task`). */
export function wrapInList(listType: NodeType, attrs: Attrs | null = null, task = false): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    let range = $from.blockRange($to);
    if (!range) return false;
    let doJoin = false;
    let outerRange = range;
    const doc = range.$from.doc;
    if (range.depth >= 2 && isItem(range.$from.node(range.depth - 1).type) && range.startIndex === 0) {
      if (range.$from.index(range.depth - 1) === 0) return false;
      const $insert = doc.resolve(range.start - 2);
      outerRange = new NodeRange($insert, $insert, range.depth);
      if (range.endIndex < range.parent.childCount) range = new NodeRange(range.$from, doc.resolve(range.$to.end(range.depth)), range.depth);
      doJoin = true;
    }
    const wrap = findWrapping(outerRange, listType, attrs, range);
    if (!wrap) return false;
    if (task) {
      const taskType = state.schema.nodes[NODE.taskItem]!;
      for (let i = 0; i < wrap.length; i++) if (wrap[i]!.type.name === NODE.listItem) wrap[i] = { type: taskType, attrs: { checked: false } };
    }
    if (dispatch) {
      const tr = state.tr;
      doWrapInList(tr, range, wrap, doJoin, listType);
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

function doWrapInList(tr: Transaction, range: NodeRange, wrappers: { type: NodeType; attrs?: Attrs | null }[], joinBefore: boolean, listType: NodeType): void {
  let content = Fragment.empty;
  for (let i = wrappers.length - 1; i >= 0; i--) content = Fragment.from(wrappers[i]!.type.create(wrappers[i]!.attrs ?? null, content));
  tr.step(new ReplaceAroundStep(range.start - (joinBefore ? 2 : 0), range.end, range.start, range.end, new Slice(content, 0, 0), wrappers.length, true));
  let found = 0;
  for (let i = 0; i < wrappers.length; i++) if (wrappers[i]!.type === listType) found = i + 1;
  const splitDepth = wrappers.length - found;
  let splitPos = range.start + wrappers.length - (joinBefore ? 2 : 0);
  const parent = range.parent;
  for (let i = range.startIndex, e = range.endIndex, first = true; i < e; i++, first = false) {
    if (!first && canSplit(tr.doc, splitPos, splitDepth)) {
      tr.split(splitPos, splitDepth);
      splitPos += 2 * splitDepth;
    }
    splitPos += parent.child(i).nodeSize;
  }
}

/** Enter inside a list item: splits the item (a new task item is unchecked); an empty last item lifts out. */
export const splitListItem: Command = (state, dispatch) => {
  const { $from, $to } = state.selection;
  const node = (state.selection as { node?: PMNode }).node;
  if ((node && node.isBlock) || $from.depth < 2 || !$from.sameParent($to)) return false;
  const grandParent = $from.node(-1);
  if (!isItem(grandParent.type)) return false;
  const itemType = grandParent.type;
  if ($from.parent.content.size === 0 && $from.node(-1).childCount === $from.indexAfter(-1)) {
    if ($from.depth === 3 || !isItem($from.node(-3).type) || $from.index(-2) !== $from.node(-2).childCount - 1) return false;
    if (dispatch) {
      let wrap = Fragment.empty;
      const depthBefore = $from.index(-1) ? 1 : $from.index(-2) ? 2 : 3;
      for (let d = $from.depth - depthBefore; d >= $from.depth - 3; d--) wrap = Fragment.from($from.node(d).type.create(freshAttrs($from.node(d)), wrap));
      const depthAfter = $from.indexAfter(-1) < $from.node(-2).childCount ? 1 : $from.indexAfter(-2) < $from.node(-3).childCount ? 2 : 3;
      const outerItem = $from.node(-3);
      wrap = wrap.append(Fragment.from(outerItem.type.createAndFill(freshAttrs(outerItem, outerItem.type.name === NODE.taskItem ? { checked: false } : {}))!));
      const start = $from.before($from.depth - (depthBefore - 1));
      const tr = state.tr.replace(start, $from.after(-depthAfter), new Slice(wrap, 4 - depthBefore, 0));
      let sel = -1;
      tr.doc.nodesBetween(start, tr.doc.content.size, (n, pos) => {
        if (sel > -1) return false;
        if (n.isTextblock && n.content.size === 0) sel = pos + 1;
        return true;
      });
      if (sel > -1) tr.setSelection(Selection.near(tr.doc.resolve(sel)));
      dispatch(tr.scrollIntoView());
    }
    return true;
  }
  const nextType = $to.pos === $from.end() ? grandParent.contentMatchAt(0).defaultType : null;
  const tr = state.tr.delete($from.pos, $to.pos);
  const task = itemType.name === NODE.taskItem;
  // At the very start of a task the new (unchecked) task is the empty one above: the task with the text keeps its state.
  const above = task && $from.parentOffset === 0 && $from.index(-1) === 0;
  const itemAttrs = freshAttrs(grandParent, task && !above ? { checked: false } : {});
  const types = nextType
    ? [{ type: itemType, attrs: itemAttrs }, { type: nextType }]
    : [
        { type: itemType, attrs: itemAttrs },
        { type: $from.parent.type, attrs: freshAttrs($from.parent) },
      ];
  if (!canSplit(tr.doc, $from.pos, 2, types)) return false;
  if (dispatch) {
    tr.split($from.pos, 2, types);
    if (above) tr.setNodeMarkup($from.before(-1), undefined, { ...grandParent.attrs, checked: false });
    dispatch(tr.scrollIntoView());
  }
  return true;
};

function itemRange(state: EditorState): NodeRange | null {
  const { $from, $to } = state.selection;
  return $from.blockRange($to, (n) => n.childCount > 0 && isItem(n.firstChild!.type)) ?? null;
}

/** Outdent (Shift-Tab): moves the item to the outer list, or out of the list. */
export const liftListItem: Command = (state, dispatch) => {
  const range = itemRange(state);
  if (!range) return false;
  if (!dispatch) return true;
  if (isItem(state.selection.$from.node(range.depth - 1).type)) return liftToOuterList(state, dispatch, range);
  return liftOutOfList(state, dispatch, range);
};

function liftToOuterList(state: EditorState, dispatch: (tr: Transaction) => void, range: NodeRange): boolean {
  const tr = state.tr;
  const end = range.end;
  const endOfList = range.$to.end(range.depth);
  const itemType = range.parent.child(range.endIndex - 1).type;
  if (end < endOfList) {
    tr.step(
      new ReplaceAroundStep(
        end - 1,
        endOfList,
        end,
        endOfList,
        new Slice(Fragment.from(itemType.create(null, range.parent.type.create(freshAttrs(range.parent)))), 1, 0),
        1,
        true,
      ),
    );
    range = new NodeRange(tr.doc.resolve(range.$from.pos), tr.doc.resolve(endOfList), range.depth);
  }
  const target = liftTarget(range);
  if (target === null || target === undefined) return false;
  tr.lift(range, target);
  const $after = tr.doc.resolve(tr.mapping.map(end, -1) - 1);
  if (canJoin(tr.doc, $after.pos) && $after.nodeBefore!.type === $after.nodeAfter!.type) tr.join($after.pos);
  dispatch(tr.scrollIntoView());
  return true;
}

function liftOutOfList(state: EditorState, dispatch: (tr: Transaction) => void, range: NodeRange): boolean {
  const tr = state.tr;
  const list = range.parent;
  for (let pos = range.end, i = range.endIndex - 1, e = range.startIndex; i > e; i--) {
    pos -= list.child(i).nodeSize;
    tr.delete(pos - 1, pos + 1);
  }
  const $start = tr.doc.resolve(range.start);
  const item = $start.nodeAfter!;
  if (tr.mapping.map(range.end) !== range.start + item.nodeSize) return false;
  const atStart = range.startIndex === 0;
  const atEnd = range.endIndex === list.childCount;
  const parent = $start.node(-1);
  const indexBefore = $start.index(-1);
  if (!parent.canReplace(indexBefore + (atStart ? 0 : 1), indexBefore + 1, item.content.append(atEnd ? Fragment.empty : Fragment.from(list)))) return false;
  const start = $start.pos;
  const end = start + item.nodeSize;
  const emptyList = (): PMNode => list.type.create(freshAttrs(list, restAttrs(list, range.startIndex)), Fragment.empty);
  tr.step(
    new ReplaceAroundStep(
      start - (atStart ? 1 : 0),
      end + (atEnd ? 1 : 0),
      start + 1,
      end - 1,
      new Slice(
        (atStart ? Fragment.empty : Fragment.from(list.copy(Fragment.empty))).append(atEnd ? Fragment.empty : Fragment.from(emptyList())),
        atStart ? 0 : 1,
        atEnd ? 0 : 1,
      ),
      atStart ? 0 : 1,
    ),
  );
  if (!atStart && !atEnd) noteSplit(tr, list);
  dispatch(tr.scrollIntoView());
  return true;
}

/** Indent (Tab): nests the item under its previous sibling. */
export const sinkListItem: Command = (state, dispatch) => {
  const range = itemRange(state);
  if (!range) return false;
  const startIndex = range.startIndex;
  if (startIndex === 0) return false;
  const parent = range.parent;
  const nodeBefore = parent.child(startIndex - 1);
  if (!isItem(nodeBefore.type)) return false;
  if (dispatch) {
    const itemType = parent.child(startIndex).type;
    const nestedBefore = nodeBefore.lastChild !== null && nodeBefore.lastChild.type === parent.type;
    const inner = Fragment.from(nestedBefore ? itemType.create() : null);
    // A new nested ordered list starts at 1: CommonMark lets only such a list interrupt the paragraph above, any other
    // start would read as a continuation line of the item above.
    const attrs = freshAttrs(parent, parent.type.name === NODE.orderedList ? { start: 1 } : {});
    const slice = new Slice(Fragment.from(itemType.create(null, Fragment.from(parent.type.create(attrs, inner)))), nestedBefore ? 3 : 1, 0);
    const before = range.start;
    const after = range.end;
    dispatch(state.tr.step(new ReplaceAroundStep(before - (nestedBefore ? 3 : 1), after, before, after, slice, 1, true)).scrollIntoView());
  }
  return true;
};

/**
 * Backspace in an empty paragraph right after a list (Enter twice at the end of an item left the list there): the
 * paragraph goes, the caret returns to the end of the list's last textblock, and the rest of the list that the Enter
 * split off joins the list again with its `tight` state from before the split, so the user is back where the first
 * Enter was pressed. Another list after it stays a list of its own (another marker is another list in Markdown).
 * ProseMirror's joinBackward wrapped the paragraph into a new item instead, which the next Backspace lifted out again
 * (the two states alternated).
 */
export const deleteEmptyAfterList: Command = (state, dispatch) => {
  const $c = state.selection instanceof TextSelection ? state.selection.$cursor : null;
  if (!$c || $c.parent.type.name !== NODE.paragraph || $c.parent.content.size > 0) return false;
  const parent = $c.node(-1);
  const index = $c.index(-1);
  const before = index > 0 ? parent.child(index - 1) : null;
  if (!before || !isList(before.type)) return false;
  const end = Selection.findFrom(state.doc.resolve($c.before()), -1, true);
  if (!end || !end.empty || end.$head.parent.type.spec.code || end.$head.pos < $c.before() - before.nodeSize) return false;
  if (dispatch) {
    const at = $c.before();
    const tr = state.tr.delete(at, $c.after());
    const next = index + 1 < parent.childCount ? parent.child(index + 1) : null;
    const split = listSplitKey.getState(state);
    const path = pathOf($c);
    if (split && split.path.length === path.length && split.path.every((p, d) => p === path[d]) && next?.type === before.type && canJoin(tr.doc, at)) {
      tr.join(at);
      const start = at - before.nodeSize;
      const joined = tr.doc.nodeAt(start);
      if (joined && isList(joined.type)) tr.setNodeMarkup(start, undefined, { ...joined.attrs, ...split.tight });
    }
    dispatch(tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(end.$head.pos, -1))).scrollIntoView());
  }
  return true;
};

/** Backspace at the very start of an item's first textblock: outdent instead of joining across the marker. */
export const liftItemAtStart: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset > 0 || $from.depth < 2) return false;
  const item = $from.node(-1);
  if (!isItem(item.type) || $from.index(-1) !== 0) return false;
  return liftListItem(state, dispatch);
};
