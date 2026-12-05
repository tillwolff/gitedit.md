import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import type { EditorState, Transaction } from 'prosemirror-state';
import { ReplaceAroundStep, ReplaceStep } from 'prosemirror-transform';
import { BLOCK_ID_ATTR } from './schema';

/**
 * ProseMirror glue for the editor (DOM-free): adopting a projection, cleaning pasted slices, history grouping.
 */

/** Meta key set on transactions that only adopt the canonical projection (they must not be printed again). */
export const BRIDGE_META = 'gitedit.md-bridge';

/**
 * A transaction that turns `state.doc` into `doc` with minimal steps: unchanged top-level nodes are kept, nodes
 * that differ only in attributes (block ids) get `setNodeMarkup`, the rest of the changed range is replaced.
 * Returns `null` when nothing differs. The transaction carries {@link BRIDGE_META} and `addToHistory: false`.
 */
export function syncTransaction(state: EditorState, doc: PMNode): Transaction | null {
  const old = state.doc;
  if (old === doc) return null;
  const tr = state.tr;
  tr.setMeta(BRIDGE_META, true).setMeta('addToHistory', false);
  let start = 0;
  const minCount = Math.min(old.childCount, doc.childCount);
  while (start < minCount && old.child(start) === doc.child(start)) start++;
  let endOld = old.childCount;
  let endNew = doc.childCount;
  while (endOld > start && endNew > start && old.child(endOld - 1) === doc.child(endNew - 1)) {
    endOld--;
    endNew--;
  }
  if (start === endOld && start === endNew) return null;
  // Attribute-only differences of equally many nodes: setNodeMarkup keeps the selection inside them.
  if (endOld - start === endNew - start) {
    let attrsOnly = true;
    for (let i = start; i < endOld && attrsOnly; i++) {
      const a = old.child(i);
      const b = doc.child(i);
      if (a.type !== b.type || !a.content.eq(b.content) || !a.sameMarkup(b.type.create(a.attrs, null, b.marks))) attrsOnly = false;
    }
    if (attrsOnly) {
      let pos = 0;
      for (let i = 0; i < start; i++) pos += old.child(i).nodeSize;
      for (let i = start; i < endOld; i++) {
        const b = doc.child(i);
        tr.setNodeMarkup(pos, b.type, b.attrs, b.marks);
        pos += old.child(i).nodeSize;
      }
      return tr;
    }
  }
  let from = 0;
  for (let i = 0; i < start; i++) from += old.child(i).nodeSize;
  let to = from;
  for (let i = start; i < endOld; i++) to += old.child(i).nodeSize;
  const nodes: PMNode[] = [];
  for (let i = start; i < endNew; i++) nodes.push(doc.child(i));
  tr.replaceWith(from, to, Fragment.from(nodes));
  return tr;
}

/** Attributes that only steer how new syntax is written (see the schema): cleared for content from elsewhere. */
const STYLE_ATTRS = ['bullet', 'delimiter', 'fence', 'style', 'markup'] as const;

function clearIds(fragment: Fragment, styles: boolean): Fragment {
  const out: PMNode[] = [];
  fragment.forEach((node) => {
    const content = node.isLeaf ? node.content : clearIds(node.content, styles);
    let patch: Record<string, unknown> | null = null;
    if (BLOCK_ID_ATTR in node.attrs && node.attrs[BLOCK_ID_ATTR] !== null) patch = { [BLOCK_ID_ATTR]: null };
    if (styles) {
      for (const a of STYLE_ATTRS) {
        if (a in node.attrs && node.attrs[a] !== null) (patch ??= {})[a] = null;
      }
    }
    if (patch) out.push(node.type.create({ ...node.attrs, ...patch }, content, node.marks));
    else if (content !== node.content) out.push(node.copy(content));
    else out.push(node);
  });
  return Fragment.from(out);
}

/**
 * A pasted/dropped slice without block ids (so it never aliases the source blocks; use in `transformPasted`).
 * `styles: true` also clears the style attributes (bullet, delimiter, fence, heading style, rule markup), so
 * content from elsewhere is written in the repo style (FR-EDIT-03).
 */
export function stripBlockIds(slice: Slice, o: { styles?: boolean } = {}): Slice {
  return new Slice(clearIds(slice.content, o.styles === true), slice.openStart, slice.openEnd);
}

/**
 * The CodeMirror `userEvent` for a ProseMirror transaction (history grouping in the canonical state):
 * `input.paste`, `input.drop`, `delete.cut`, `input.type.compose.start` / `input.type.compose` (IME),
 * `input.type` (insertions), `delete` (pure deletions), else `input`.
 *
 * ProseMirror numbers each IME composition (the `composition` meta). Like CodeMirror, only the later changes of one
 * composition are `input.type.compose` (the history always joins them); its first change is
 * `input.type.compose.start`, which joins earlier typing only when it is close in time and place (FR-EDIT-15).
 *
 * @param lastComposition the `composition` meta of the last composition change the caller printed (`undefined`: none),
 *   so a change of the same composition is told apart from the first change of a new one.
 */
export function userEventFor(tr: Transaction, lastComposition?: unknown): string {
  const ui = tr.getMeta('uiEvent') as string | undefined;
  if (ui === 'paste') return 'input.paste';
  if (ui === 'drop') return 'input.drop';
  if (ui === 'cut') return 'delete.cut';
  const composition: unknown = tr.getMeta('composition');
  if (composition !== undefined) return composition === lastComposition ? 'input.type.compose' : 'input.type.compose.start';
  let inserted = false;
  let deleted = false;
  let structural = false;
  for (const step of tr.steps) {
    if (step instanceof ReplaceStep) {
      const s = step as unknown as { from: number; to: number; slice: Slice };
      if (s.slice.size > 0) inserted = true;
      if (s.to > s.from) deleted = true;
    } else if (step instanceof ReplaceAroundStep) structural = true;
    else structural = true;
  }
  if (structural) return 'input';
  if (inserted) return 'input.type';
  if (deleted) return 'delete';
  return 'input';
}
