import {
  Fragment,
  type Attrs,
  type Mark,
  type MarkType as PMMarkType,
  type Node as PMNode,
  type NodeType,
  type ResolvedPos,
  type Schema,
} from 'prosemirror-model';
import { NodeSelection, Selection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { liftTarget, findWrapping } from 'prosemirror-transform';
import { toggleMark as pmToggleMark } from 'prosemirror-commands';
import { BLOCK_ID_ATTR, NODE, MARK, markdownToSlice } from '@gitedit/md-bridge';
import type { BlockType, MarkType, MermaidTemplate, SlashItemId } from '../types';
import { isItem, isList, liftListItem, wrapInList } from './lists';

/**
 * Editor commands on the md-bridge schema (FR-EDIT-04, FR-EDIT-05, FR-EDIT-10). Every command is a plain ProseMirror
 * `Command`; its transaction goes through the format-preserving printer like typing does, so the output follows the
 * repo style (FR-EDIT-03: style attributes stay `null` on new nodes).
 */

export const MARK_OF: Readonly<Record<Exclude<MarkType, 'link'>, string>> = { bold: MARK.strong, italic: MARK.em, strike: MARK.strike, code: MARK.code };

export function markType(schema: Schema, mark: Exclude<MarkType, 'link'>): PMMarkType {
  return schema.marks[MARK_OF[mark]]!;
}

export function toggleMark(mark: Exclude<MarkType, 'link'>): Command {
  return (state, dispatch) => pmToggleMark(markType(state.schema, mark))(state, dispatch);
}

/** Is the mark active on the selection (all of it) or in the stored marks at the caret? */
export function markActive(state: EditorState, type: PMMarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  let found = false;
  let all = true;
  let any = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isInline) return true;
    if (node.isText || node.isAtom) {
      any = true;
      if (type.isInSet(node.marks)) found = true;
      else all = false;
    }
    return false;
  });
  return any ? all && found : false;
}

export function activeMarks(state: EditorState): Record<MarkType, boolean> {
  const s = state.schema;
  return {
    bold: markActive(state, s.marks[MARK.strong]!),
    italic: markActive(state, s.marks[MARK.em]!),
    strike: markActive(state, s.marks[MARK.strike]!),
    code: markActive(state, s.marks[MARK.code]!),
    link: markActive(state, s.marks[MARK.link]!),
  };
}

/** The link mark at/around the selection (caret or start of the selection), with its range. */
export function linkAt(state: EditorState): { mark: Mark; from: number; to: number } | null {
  const type = state.schema.marks[MARK.link]!;
  const { $from } = state.selection;
  const parent = $from.parent;
  if (!parent.inlineContent) return null;
  const idx = $from.index();
  const candidates: number[] = [];
  if (idx < parent.childCount) candidates.push(idx);
  if ($from.textOffset === 0 && idx > 0) candidates.push(idx - 1);
  for (const i of candidates) {
    const mark = type.isInSet(parent.child(i).marks);
    if (!mark) continue;
    let a = i;
    let b = i;
    while (a > 0 && mark.isInSet(parent.child(a - 1).marks)) a--;
    while (b < parent.childCount - 1 && mark.isInSet(parent.child(b + 1).marks)) b++;
    let from = $from.start();
    for (let k = 0; k < a; k++) from += parent.child(k).nodeSize;
    let to = from;
    for (let k = a; k <= b; k++) to += parent.child(k).nodeSize;
    return { mark, from, to };
  }
  return null;
}

/**
 * Sets or removes a link (FR-EDIT-10). New links are inline links (`kind: null`, printed `[text](href)`); an
 * existing link whose target does not change keeps its kind (reference links stay reference links), except an
 * autolink given other text: its target would follow the text (`autolinkTargets`).
 */
export function setLink(href: string | null, text?: string): Command {
  return (state, dispatch) => {
    const type = state.schema.marks[MARK.link]!;
    const existing = linkAt(state);
    let { from, to } = state.selection;
    if (state.selection.empty && existing) ({ from, to } = existing);
    if (href === null) {
      if (from === to) return false;
      if (dispatch) dispatch(state.tr.removeMark(from, to, type).scrollIntoView());
      return true;
    }
    const retext = text !== undefined && text.length > 0 && from !== to && text !== state.doc.textBetween(from, to);
    const same = existing && existing.mark.attrs['href'] === href && !(retext && existing.mark.attrs['kind'] === 'autolink');
    const attrs = same ? existing.mark.attrs : { href, title: null, kind: null, ref: null };
    const tr = state.tr;
    if (from === to) {
      const label = text && text.length ? text : href;
      tr.insert(from, state.schema.text(label, [...state.selection.$from.marks().filter((m) => m.type !== type), type.create(attrs)]));
      tr.setSelection(TextSelection.create(tr.doc, from + label.length));
      tr.removeStoredMark(type);
    } else {
      if (retext) {
        tr.insertText(text, from, to);
        to = from + text.length;
      }
      tr.removeMark(from, to, type).addMark(from, to, type.create(attrs));
    }
    if (dispatch) dispatch(tr.scrollIntoView());
    return true;
  };
}

// ---------------------------------------------------------------------------------------------------- block types

/** The block type of the selection for the toolbar's "Text ▾" (nearest structure wins). */
export function blockTypeAt(state: EditorState): BlockType | null {
  const { $from } = state.selection;
  const parent = $from.parent;
  if (parent.type.name === NODE.heading) {
    const level = parent.attrs['level'] as number;
    if (level === 1) return 'heading1';
    if (level === 2) return 'heading2';
    if (level === 3) return 'heading3';
    return null;
  }
  for (let d = $from.depth - 1; d > 0; d--) {
    const n = $from.node(d);
    if (n.type.name === NODE.taskItem) return 'taskList';
    if (n.type.name === NODE.listItem) return $from.node(d - 1).type.name === NODE.orderedList ? 'orderedList' : 'bulletList';
    if (n.type.name === NODE.blockquote) return 'quote';
  }
  if (parent.type.name === NODE.paragraph) return 'paragraph';
  return null;
}

/** Keeps `blockId` (md-bridge pairs a converted textblock with its record, FR-EDIT-02). */
function keepId(extra: Attrs): (old: PMNode) => Attrs {
  return (old) => ({ [BLOCK_ID_ATTR]: old.attrs[BLOCK_ID_ATTR] ?? null, ...extra });
}

function setTextblockType(type: NodeType, attrs: Attrs): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    let applicable = false;
    state.doc.nodesBetween($from.pos, $to.pos, (node) => {
      if (applicable) return false;
      if (!node.isTextblock || node.hasMarkup(type, { ...node.attrs, ...attrs })) return true;
      if (node.type.name === NODE.paragraph || node.type.name === NODE.heading) applicable = true;
      return false;
    });
    if (!applicable) return false;
    if (dispatch) {
      const tr = state.tr;
      state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
        if (!node.isTextblock) return true;
        if (node.type.name === NODE.paragraph || node.type.name === NODE.heading) tr.setNodeMarkup(pos, type, keepId(attrs)(node));
        return false;
      });
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

function nearest(state: EditorState, pred: (n: PMNode) => boolean): { node: PMNode; pos: number; depth: number } | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (pred(n)) return { node: n, pos: $from.before(d), depth: d };
  }
  return null;
}

function liftAll(state: EditorState, dispatch: ((tr: Transaction) => void) | undefined, pred: (n: PMNode) => boolean): boolean {
  // Repeated single-level lifts collected into one transaction.
  let s = state;
  let tr: Transaction | null = null;
  for (let i = 0; i < 12; i++) {
    const hit = nearest(s, pred);
    if (!hit) break;
    let next: Transaction | null = null;
    const capture = (t: Transaction) => (next = t);
    if (isList(hit.node.type) || isItem(hit.node.type)) {
      if (!liftListItem(s, capture)) break;
    } else {
      const { $from, $to } = s.selection;
      const range = $from.blockRange($to, (n) => n === hit.node);
      const target = range ? liftTarget(range) : null;
      if (!range || target === null || target === undefined) break;
      next = s.tr.lift(range, target);
    }
    if (!next) break;
    const t: Transaction = next;
    if (!tr) tr = s.tr;
    for (const step of t.steps) tr.step(step);
    // `t` ran on the state these steps produce, so its selection already addresses `tr.doc`.
    tr.setSelection(Selection.fromJSON(tr.doc, t.selection.toJSON()));
    s = s.apply(t);
  }
  if (!tr) return false;
  if (dispatch) dispatch(tr.scrollIntoView());
  return true;
}

const inList = (n: PMNode) => isList(n.type);
const inQuote = (n: PMNode) => n.type.name === NODE.blockquote;

/** "Text ▾" / Mod-Alt-0..3 / the slash menu's text items on an existing block. */
export function setBlockType(blockType: BlockType): Command {
  return (state, dispatch) => {
    const s = state.schema;
    switch (blockType) {
      case 'paragraph': {
        if (state.selection.$from.parent.type.name === NODE.heading) return setTextblockType(s.nodes[NODE.paragraph]!, {})(state, dispatch);
        if (nearest(state, inList)) return liftAll(state, dispatch, inList);
        if (nearest(state, inQuote)) return liftAll(state, dispatch, inQuote);
        return false;
      }
      case 'heading1':
      case 'heading2':
      case 'heading3':
        return setTextblockType(s.nodes[NODE.heading]!, { level: Number(blockType.slice(-1)), style: null })(state, dispatch);
      case 'quote': {
        if (nearest(state, inQuote)) return liftAll(state, dispatch, inQuote);
        const { $from, $to } = state.selection;
        const range = $from.blockRange($to);
        const wrapping = range && findWrapping(range, s.nodes[NODE.blockquote]!);
        if (!range || !wrapping) return false;
        if (dispatch) dispatch(state.tr.wrap(range, wrapping).scrollIntoView());
        return true;
      }
      case 'bulletList':
      case 'orderedList':
      case 'taskList': {
        const listType = s.nodes[blockType === 'orderedList' ? NODE.orderedList : NODE.bulletList]!;
        const task = blockType === 'taskList';
        const hit = nearest(state, inList);
        if (hit) {
          const itemsTask = hit.node.firstChild?.type.name === NODE.taskItem;
          if (hit.node.type === listType && itemsTask === task) return liftAll(state, dispatch, inList);
          if (dispatch) {
            const tr = state.tr;
            if (hit.node.type !== listType)
              tr.setNodeMarkup(hit.pos, listType, {
                [BLOCK_ID_ATTR]: hit.node.attrs[BLOCK_ID_ATTR] ?? null,
                tight: hit.node.attrs['tight'] ?? true,
                forcedLoose: hit.node.attrs['forcedLoose'] ?? false,
                forcedTight: hit.node.attrs['forcedTight'] ?? false,
              });
            if (itemsTask !== task) {
              const itemType = s.nodes[task ? NODE.taskItem : NODE.listItem]!;
              hit.node.forEach((item, offset) => {
                tr.setNodeMarkup(hit.pos + 1 + offset, itemType, { [BLOCK_ID_ATTR]: item.attrs[BLOCK_ID_ATTR] ?? null, ...(task ? { checked: false } : {}) });
              });
            }
            dispatch(tr.scrollIntoView());
          }
          return true;
        }
        return wrapInList(listType, null, task)(state, dispatch);
      }
    }
  };
}

// ---------------------------------------------------------------------------------------------------- inserting

/** Starter templates of the Mermaid block (FR-EDIT-07). */
export const MERMAID_TEMPLATES: Readonly<Record<MermaidTemplate, { readonly label: string; readonly source: string }>> = {
  flowchart: { label: 'Flowchart', source: 'flowchart LR\n  A[Start] --> B{Decision}\n  B -->|Yes| C[Do it]\n  B -->|No| D[Skip]' },
  sequence: { label: 'Sequence', source: 'sequenceDiagram\n  participant A as Client\n  participant B as Server\n  A->>B: Request\n  B-->>A: Response' },
  class: { label: 'Class', source: 'classDiagram\n  class Page {\n    +String path\n    +save()\n  }\n  Page <|-- Guide' },
  state: { label: 'State', source: 'stateDiagram-v2\n  [*] --> Draft\n  Draft --> Review\n  Review --> Published\n  Published --> [*]' },
  er: { label: 'Entity relationship', source: 'erDiagram\n  REPO ||--o{ PAGE : contains\n  PAGE ||--o{ LINK : has' },
  gantt: {
    label: 'Gantt',
    source: 'gantt\n  title Release plan\n  dateFormat YYYY-MM-DD\n  section Build\n  Implement :a1, 2026-10-01, 7d\n  Test      :after a1, 3d',
  },
};

function para(schema: Schema, content?: PMNode | Fragment | null): PMNode {
  return schema.nodes[NODE.paragraph]!.create(null, content ?? null);
}

/** The nodes a slash item inserts (asset items are asynchronous and handled by the controller). */
export function blockFor(schema: Schema, item: SlashItemId, o: { template?: string } = {}): PMNode[] | null {
  const n = schema.nodes;
  switch (item) {
    case 'h1':
    case 'h2':
    case 'h3':
      return [n[NODE.heading]!.create({ level: Number(item.slice(1)) })];
    case 'bullet':
      return [n[NODE.bulletList]!.create(null, n[NODE.listItem]!.create(null, para(schema)))];
    case 'ordered':
      return [n[NODE.orderedList]!.create(null, n[NODE.listItem]!.create(null, para(schema)))];
    case 'task':
      return [n[NODE.bulletList]!.create(null, n[NODE.taskItem]!.create({ checked: false }, para(schema)))];
    case 'quote':
      return [n[NODE.blockquote]!.create(null, para(schema))];
    case 'divider':
      return [n[NODE.horizontalRule]!.create(), para(schema)];
    case 'table': {
      const header = (t: string) => n[NODE.tableHeader]!.create(null, t ? schema.text(t) : null);
      const cell = () => n[NODE.tableCell]!.create(null);
      return [
        n[NODE.table]!.create(null, [
          n[NODE.tableRow]!.create(null, [header('Column 1'), header('Column 2')]),
          n[NODE.tableRow]!.create(null, [cell(), cell()]),
        ]),
      ];
    }
    case 'code':
      return [n[NODE.codeBlock]!.create({ info: '' })];
    case 'alert':
      return [n[NODE.alert]!.create({ alertType: 'NOTE' }, para(schema))];
    case 'details':
      // A selected placeholder body, so typing replaces it (an empty body would print fine as well).
      return [n[NODE.details]!.create({ summary: 'Details' }, para(schema, schema.text('Details content')))];
    case 'mermaid': {
      const key = (o.template ?? 'flowchart') as MermaidTemplate;
      const src = MERMAID_TEMPLATES[key]?.source ?? o.template ?? MERMAID_TEMPLATES.flowchart.source;
      return [n[NODE.mermaid]!.create({ info: 'mermaid' }, schema.text(src))];
    }
    case 'math':
      return [n[NODE.mathBlock]!.create({ syntax: 'dollar' })];
    case 'image':
    case 'drawio':
      return null;
  }
}

function isEmptyParagraph(node: PMNode): boolean {
  return node.type.name === NODE.paragraph && node.content.size === 0;
}

/**
 * Inserts block nodes at the selection: an empty paragraph holding the caret is replaced (the slash menu case),
 * otherwise the nodes go after the textblock's nearest block, or after the top-level block when they do not fit
 * there. The caret lands in the first inserted textblock (or the node is selected).
 */
export function insertBlocks(nodes: readonly PMNode[], o: { afterTopLevel?: number } = {}): Command {
  return (state, dispatch) => {
    if (nodes.length === 0) return false;
    const frag = Fragment.from(nodes as PMNode[]);
    const tr = state.tr;
    let at: number;
    if (o.afterTopLevel !== undefined) {
      at = o.afterTopLevel;
      tr.insert(at, frag);
    } else {
      const { $from } = state.selection;
      const tb = $from.parent;
      if ($from.depth >= 1 && tb.isTextblock && isEmptyParagraph(tb) && canReplaceAt($from, frag)) {
        at = $from.before();
        tr.replaceWith(at, $from.after(), frag);
      } else {
        at = insertionPoint(state, frag);
        tr.insert(at, frag);
      }
    }
    placeCaret(tr, at, at + frag.size);
    if (dispatch) dispatch(tr.scrollIntoView());
    return true;
  };
}

function canReplaceAt($pos: ResolvedPos, frag: Fragment): boolean {
  const d = $pos.depth;
  const parent = $pos.node(d - 1);
  const index = $pos.index(d - 1);
  return parent.canReplace(index, index + 1, frag);
}

function insertionPoint(state: EditorState, frag: Fragment): number {
  const { $from } = state.selection;
  if (state.selection instanceof NodeSelection && state.selection.node.isBlock) {
    const $after = state.doc.resolve(state.selection.to);
    const parent = $after.parent;
    if (parent.canReplace($after.index(), $after.index(), frag)) return state.selection.to;
  }
  for (let d = $from.depth; d >= 1; d--) {
    const pos = $from.after(d);
    const $p = state.doc.resolve(pos);
    if ($p.parent.canReplace($p.index(), $p.index(), frag) && !$p.parent.isTextblock) {
      // Never inside a table (cells are inline-only).
      if ($p.parent.type.spec.tableRole) continue;
      return pos;
    }
  }
  return state.doc.content.size;
}

function placeCaret(tr: Transaction, at: number, end: number): void {
  let target: { pos: number; node: PMNode } | null = null;
  let atom = -1;
  tr.doc.nodesBetween(at, Math.min(tr.doc.content.size, end), (node, pos) => {
    if (target) return false;
    if (pos < at) return true;
    if (node.isTextblock) {
      target = { pos, node };
      return false;
    }
    if (atom < 0 && node.isAtom && node.isBlock) atom = pos;
    return true;
  });
  const t = target as { pos: number; node: PMNode } | null;
  if (t) {
    // A placeholder (table header, details body) is selected so typing replaces it; code starts at its beginning.
    if (t.node.type.spec.code || t.node.content.size === 0) tr.setSelection(TextSelection.create(tr.doc, t.pos + 1));
    else tr.setSelection(TextSelection.create(tr.doc, t.pos + 1, t.pos + 1 + t.node.content.size));
  } else if (atom >= 0) tr.setSelection(NodeSelection.create(tr.doc, atom));
}

/** Parses Markdown into a slice (repo style) and puts it at the selection (FR-EDIT-11/12). */
export function insertMarkdown(markdown: string): Command {
  return (state, dispatch) => {
    const slice = markdownToSlice(markdown, state.schema);
    if (slice.size === 0) return false;
    if (dispatch) dispatch(state.tr.replaceSelection(slice).scrollIntoView().setMeta('uiEvent', 'paste'));
    return true;
  };
}

// ---------------------------------------------------------------------------------------------------- blocks

/** Position and node of the block with `blockId` (any depth). */
export function findBlock(doc: PMNode, blockId: string): { node: PMNode; pos: number } | null {
  let out: { node: PMNode; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (out) return false;
    if (node.attrs[BLOCK_ID_ATTR] === blockId) {
      out = { node, pos };
      return false;
    }
    return !node.isTextblock;
  });
  return out;
}

/** Index and position of the top-level block holding `pos`. */
export function topLevelAt(doc: PMNode, pos: number): { index: number; pos: number; node: PMNode } | null {
  if (doc.childCount === 0) return null;
  const $p = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  const index = $p.depth === 0 ? Math.min($p.index(0), doc.childCount - 1) : $p.index(0);
  let start = 0;
  for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
  return { index, pos: start, node: doc.child(index) };
}

/** Moves a top-level block to `toIndex` (grip drag, Alt-↑/↓, block menu). Keeps its node (and id). */
export function moveTopLevel(fromIndex: number, toIndex: number): Command {
  return (state, dispatch) => {
    const doc = state.doc;
    if (fromIndex < 0 || fromIndex >= doc.childCount) return false;
    const node = doc.child(fromIndex);
    if (node.type.name === NODE.frontMatter) return false;
    const minIndex = doc.firstChild?.type.name === NODE.frontMatter ? 1 : 0;
    const to = Math.max(minIndex, Math.min(doc.childCount - 1, toIndex));
    if (to === fromIndex) return false;
    if (dispatch) {
      let from = 0;
      for (let i = 0; i < fromIndex; i++) from += doc.child(i).nodeSize;
      const { $head } = state.selection;
      const rel = $head.pos - from;
      const inside = rel >= 0 && rel <= node.nodeSize;
      const tr = state.tr.delete(from, from + node.nodeSize);
      let insertAt = 0;
      const after = tr.doc;
      for (let i = 0; i < to; i++) insertAt += after.child(i).nodeSize;
      tr.insert(insertAt, node);
      if (inside) {
        const target = insertAt + rel;
        tr.setSelection(Selection.near(tr.doc.resolve(Math.min(target, tr.doc.content.size))));
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Moves the top-level block holding the caret up or down (Alt-↑ / Alt-↓, FR-EDIT-18). */
export function moveCurrentBlock(dir: -1 | 1): Command {
  return (state, dispatch) => {
    const top = topLevelAt(state.doc, state.selection.from);
    if (!top) return false;
    return moveTopLevel(top.index, top.index + dir)(state, dispatch);
  };
}

export function deleteTopLevel(index: number): Command {
  return (state, dispatch) => {
    const doc = state.doc;
    if (index < 0 || index >= doc.childCount) return false;
    let from = 0;
    for (let i = 0; i < index; i++) from += doc.child(i).nodeSize;
    const node = doc.child(index);
    if (dispatch) {
      const tr = state.tr;
      if (doc.childCount === 1 || (doc.childCount === 2 && doc.firstChild?.type.name === NODE.frontMatter && index === 1))
        tr.replaceWith(from, from + node.nodeSize, para(state.schema));
      else tr.delete(from, from + node.nodeSize);
      tr.setSelection(Selection.near(tr.doc.resolve(Math.min(from, tr.doc.content.size))));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/** Sets a code block's language (FR-EDIT-09); `mermaid` turns it into a Mermaid block and back. */
export function setCodeLanguage(blockPos: number, language: string | null): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(blockPos);
    if (!node || !node.type.spec.code) return false;
    const lang = (language ?? '').trim();
    const s = state.schema;
    const info = node.type.name === NODE.mathBlock ? '' : (node.attrs['info'] as string);
    const rest = info.replace(/^\S*/, '');
    const type = lang === 'mermaid' ? s.nodes[NODE.mermaid]! : s.nodes[NODE.codeBlock]!;
    const attrs = { [BLOCK_ID_ATTR]: node.attrs[BLOCK_ID_ATTR] ?? null, fence: node.attrs['fence'] ?? null, info: lang ? lang + rest : rest.trimStart() };
    if (dispatch) dispatch(state.tr.setNodeMarkup(blockPos, type, attrs));
    return true;
  };
}
