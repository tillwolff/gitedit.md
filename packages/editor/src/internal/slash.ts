import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import { NODE } from '@gitedit/md-bridge';
import type { SlashItem } from '../types';

/**
 * Slash menu state (FR-EDIT-05): opened by "/" at the start of an empty paragraph (or by the block handle's "+");
 * the text after the "/" filters the items; ↑ ↓ ← → move across the two columns, ↵ / Tab insert, Esc closes and keeps
 * the "/" as text. The menu itself (an ARIA listbox controlled by the editor, combobox pattern) is chrome.
 */
export interface SlashState {
  /** Position of the "/" character. */
  readonly from: number;
  readonly query: string;
  readonly index: number;
}

export const slashKey = new PluginKey<SlashState | null>('gitedit-slash');

type SlashMeta = { open: number } | { close: true } | { index: number };

export function slashMeta(tr: Transaction, meta: SlashMeta): Transaction {
  return tr.setMeta(slashKey, meta);
}

export function getSlash(state: EditorState): SlashState | null {
  return slashKey.getState(state) ?? null;
}

/** Can the menu open at the caret ("/" typed at the start of an empty paragraph, outside code and tables)? */
export function slashAllowed(state: EditorState): boolean {
  const { $from, empty } = state.selection;
  if (!empty) return false;
  const parent = $from.parent;
  if (parent.type.name !== NODE.paragraph || parent.content.size !== 0) return false;
  for (let d = $from.depth - 1; d > 0; d--) if ($from.node(d).type.spec.tableRole) return false;
  return true;
}

export function slashPlugin(o: {
  onKey: (state: SlashState, key: string, view: import('prosemirror-view').EditorView) => boolean;
  maxQuery?: number;
}): Plugin<SlashState | null> {
  return new Plugin<SlashState | null>({
    key: slashKey,
    state: {
      init: () => null,
      apply(tr, prev, _old, state) {
        const meta = tr.getMeta(slashKey) as SlashMeta | undefined;
        if (meta && 'close' in meta) return null;
        if (meta && 'open' in meta) return { from: meta.open, query: '', index: 0 };
        if (!prev) return null;
        const from = tr.mapping.map(prev.from, -1);
        const sel = state.selection;
        if (!sel.empty || sel.from <= from) return null;
        const $from = state.doc.resolve(from);
        if (sel.$from.parent !== $from.parent || !$from.parent.isTextblock) return null;
        const text = state.doc.textBetween(from, sel.from, '\n', '￼');
        if (!text.startsWith('/')) return null;
        const query = text.slice(1);
        if (query.length > (o.maxQuery ?? 40) || /\s{2}|^\s/.test(query)) return null;
        let index = prev.index;
        if (meta && 'index' in meta) index = meta.index;
        else if (query !== prev.query) index = 0;
        return { from, query, index };
      },
    },
    props: {
      handleKeyDown(view, event) {
        const s = slashKey.getState(view.state);
        if (!s) return false;
        if (event.isComposing) return false;
        const k = event.key;
        if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Enter' || k === 'Tab' || k === 'Escape') {
          if (o.onKey(s, k, view)) {
            event.preventDefault();
            return true;
          }
        }
        return false;
      },
    },
  });
}

/** Column layout of the filtered items: groups in design order ("Text", "Insert"). */
export function slashColumns(items: readonly SlashItem[]): SlashItem[][] {
  const text = items.filter((i) => i.group === 'Text');
  const insert = items.filter((i) => i.group === 'Insert');
  return [text, insert].filter((c) => c.length > 0);
}

/** The next active index for an arrow key (two columns side by side, Edit.md §2.3 f). */
export function moveSlashIndex(items: readonly SlashItem[], index: number, key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'): number {
  if (items.length === 0) return 0;
  const cols = slashColumns(items);
  const current = items[Math.max(0, Math.min(index, items.length - 1))]!;
  let col = cols.findIndex((c) => c.includes(current));
  let row = cols[col]!.indexOf(current);
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    // Linear through the list (wraps).
    const next = (index + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    return next;
  }
  if (cols.length < 2) return index;
  col = (col + (key === 'ArrowRight' ? 1 : -1) + cols.length) % cols.length;
  row = Math.min(row, cols[col]!.length - 1);
  return items.indexOf(cols[col]![row]!);
}
