import type { Mark, Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { ReplaceAroundStep, ReplaceStep } from 'prosemirror-transform';
import { BLOCK_ID_ATTR, BRIDGE_META, MARK, NODE } from '@gitedit/md-bridge';

/**
 * Model-level plugins that keep ProseMirror documents inside what the md-bridge printer can encode.
 */

function structural(trs: readonly Transaction[]): boolean {
  for (const tr of trs) {
    if (tr.getMeta(BRIDGE_META)) continue;
    for (const step of tr.steps) {
      if (step instanceof ReplaceAroundStep) return true;
      if (step instanceof ReplaceStep) {
        const slice = (step as unknown as { slice: { openStart: number; content: { firstChild: PMNode | null; childCount: number } } }).slice;
        if (slice.openStart > 0) return true;
        const first = slice.content.firstChild;
        if (first && !first.isInline) return true;
      }
    }
  }
  return false;
}

/** New top-level children of `doc` (not present in `old`), with their positions. */
function newChildren(old: PMNode, doc: PMNode): { node: PMNode; pos: number }[] {
  const prev = new Set<PMNode>();
  old.forEach((n) => prev.add(n));
  const out: { node: PMNode; pos: number }[] = [];
  doc.forEach((n, pos) => {
    if (!prev.has(n)) out.push({ node: n, pos });
  });
  return out;
}

/**
 * Splitting a block copies its attributes, so both halves would carry the same `blockId` (md-bridge would then
 * re-project to repair the pairing). This clears the id of every later duplicate in the changed blocks, so the
 * first half stays paired with the original record (FR-EDIT-02).
 */
export function uniqueBlockIds(): Plugin {
  return new Plugin({
    key: new PluginKey('gitedit-unique-ids'),
    appendTransaction(trs, oldState, newState) {
      if (!trs.some((t) => t.docChanged) || !structural(trs)) return null;
      const changed = newChildren(oldState.doc, newState.doc);
      if (changed.length === 0) return null;
      const seen = new Map<string, number>();
      const dupes: { pos: number; node: PMNode }[] = [];
      const changedSet = new Set(changed.map((c) => c.node));
      newState.doc.forEach((top, topPos) => {
        const inChanged = changedSet.has(top);
        const visit = (node: PMNode, pos: number) => {
          const id = node.attrs[BLOCK_ID_ATTR] as string | null | undefined;
          if (id) {
            if (seen.has(id)) {
              if (inChanged) dupes.push({ pos, node });
            } else seen.set(id, pos);
          }
        };
        visit(top, topPos);
        if (!top.isTextblock && !top.isAtom)
          top.descendants((n, p) => {
            visit(n, topPos + 1 + p);
            return !n.isTextblock;
          });
      });
      if (dupes.length === 0) return null;
      const tr = newState.tr;
      for (const d of dupes) tr.setNodeMarkup(d.pos, undefined, { ...d.node.attrs, [BLOCK_ID_ATTR]: null });
      return tr.setMeta('addToHistory', false);
    },
  });
}

/** CommonMark autolinks (spec 6.5): `<scheme:…>` without spaces, controls or angle brackets, and `<email>`. */
const URI_AUTOLINK = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>\p{Cc}]*$/u;
const EMAIL_AUTOLINK = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** The target `<text>` links to, or `null` when `text` is no autolink. */
function autolinkTarget(text: string): string | null {
  if (URI_AUTOLINK.test(text)) return text;
  return EMAIL_AUTOLINK.test(text) ? 'mailto:' + text : null;
}

/** The ranges the steps of `trs` changed, in the coordinates of the last document. */
function changedRanges(trs: readonly Transaction[]): { from: number; to: number }[] {
  let out: { from: number; to: number }[] = [];
  for (const tr of trs)
    for (const step of tr.steps) {
      const map = step.getMap();
      out = out.map((r) => ({ from: map.map(r.from, -1), to: map.map(r.to, 1) }));
      map.forEach((_oldFrom, _oldTo, from, to) => out.push({ from, to }));
    }
  return out;
}

/**
 * An autolink (`<https://…>`, `<team@example.com>`) shows its target as its text, so editing the text edits the
 * target (FR-EDIT-10): the link's `href` follows the text while it is still an autolink, and md-bridge keeps writing
 * `<…>`. Text that is no longer one keeps the last target (written `[text](href)`). A target set in the link form makes
 * an inline link (`kind: null`), which this leaves alone.
 */
export function autolinkTargets(): Plugin {
  return new Plugin({
    key: new PluginKey('gitedit-autolink-targets'),
    appendTransaction(trs, _oldState, newState) {
      // Bridge transactions bring the projection of the canonical text, where every autolink shows its target.
      if (!trs.some((t) => t.docChanged && !t.getMeta(BRIDGE_META))) return null;
      const doc = newState.doc;
      const blocks = new Map<number, PMNode>();
      for (const r of changedRanges(trs))
        doc.nodesBetween(Math.max(0, r.from - 1), Math.min(doc.content.size, r.to + 1), (n, pos) => {
          if (n.isTextblock) blocks.set(pos, n);
          return !n.isTextblock;
        });
      let tr: Transaction | null = null;
      // The marks stored for the next typed character (typing over a link's text keeps the link on it): they follow
      // the rewritten link, or the rest of the target would be typed after the link (its end does not grow).
      let stored = newState.storedMarks;
      for (const [pos, block] of blocks) {
        let run: { mark: Mark; from: number; to: number; text: string | null } | null = null;
        const flush = () => {
          if (!run || run.text === null) return;
          const href = String(run.mark.attrs['href']);
          if (href === run.text || href === 'mailto:' + run.text) return;
          const target = autolinkTarget(run.text);
          if (target === null) return;
          tr ??= newState.tr;
          const old = run.mark;
          const next = old.type.create({ ...old.attrs, href: target });
          tr.removeMark(run.from, run.to, old).addMark(run.from, run.to, next);
          stored = stored?.map((m) => (m.eq(old) ? next : m)) ?? null;
        };
        block.forEach((child, offset) => {
          const from = pos + 1 + offset;
          const mark = child.marks.find((m) => m.type.name === MARK.link && m.attrs['kind'] === 'autolink') ?? null;
          if (run && mark && run.mark.eq(mark)) {
            run.to = from + child.nodeSize;
            run.text = child.isText && run.text !== null ? run.text + child.text! : null;
            return;
          }
          flush();
          run = mark ? { mark, from, to: from + child.nodeSize, text: child.isText ? child.text! : null } : null;
        });
        flush();
      }
      // Steps clear the stored marks of a transaction: set them again.
      const out = tr as Transaction | null;
      if (out && stored) out.setStoredMarks(stored);
      return out;
    },
  });
}

/**
 * GFM tables (FR-EDIT-06): the first row holds header cells and every other row body cells; a column's alignment is
 * the header cell's `align`, copied to every cell. `prosemirror-tables` commands (add a row above the header, move
 * rows) can break both; this repairs them in the same dispatch.
 */
export function gfmTables(): Plugin {
  return new Plugin({
    key: new PluginKey('gitedit-gfm-tables'),
    appendTransaction(trs, oldState, newState) {
      if (!trs.some((t) => t.docChanged)) return null;
      const header = newState.schema.nodes[NODE.tableHeader]!;
      const cell = newState.schema.nodes[NODE.tableCell]!;
      let tr: Transaction | null = null;
      for (const { node, pos } of newChildren(oldState.doc, newState.doc)) {
        const tables: { node: PMNode; pos: number }[] = [];
        if (node.type.name === NODE.table) tables.push({ node, pos });
        else if (!node.isTextblock && !node.isAtom)
          node.descendants((n, p) => {
            if (n.type.name === NODE.table) {
              tables.push({ node: n, pos: pos + 1 + p });
              return false;
            }
            return !n.isTextblock;
          });
        for (const t of tables) {
          const aligns: (string | null)[] = [];
          t.node.firstChild?.forEach((c) => aligns.push((c.attrs['align'] as string | null) ?? null));
          let rowPos = t.pos + 1;
          t.node.forEach((row, _o, r) => {
            let cellPos = rowPos + 1;
            row.forEach((c, _co, ci) => {
              const want = r === 0 ? header : cell;
              const align = aligns[ci] ?? null;
              const spans = (c.attrs['colspan'] as number) !== 1 || (c.attrs['rowspan'] as number) !== 1;
              if (c.type !== want || (c.attrs['align'] ?? null) !== align || spans) {
                tr ??= newState.tr;
                tr.setNodeMarkup(tr.mapping.map(cellPos), want, { ...c.attrs, align, colspan: 1, rowspan: 1 });
              }
              cellPos += c.nodeSize;
            });
            rowPos += row.nodeSize;
          });
        }
      }
      return tr;
    },
  });
}
