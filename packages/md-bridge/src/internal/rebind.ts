import type { Node as PMNode } from 'prosemirror-model';
import { isEmptyParagraph, startsWithText } from './keys';
import { newBlockId, type CellSrc, type ContainerSrc, type ListSrc, type RowSrc, type SrcNode, type TableSrc, type TextSrc } from './model';

/**
 * After validation, the source tree comes from projecting the re-parsed bytes. `rebind` points it at the user's
 * ProseMirror nodes (identity = clean next time) and takes over their block ids. Empty paragraphs (which print as
 * nothing) get phantom source nodes. Returns `null` when the structures do not line up.
 */
export function rebind(src: SrcNode, pm: PMNode): SrcNode | null {
  const id = (pm.attrs['blockId'] as string | null | undefined) ?? src.id;
  switch (src.kind) {
    case 'text':
      if (pm.type.name === 'table_header' || pm.type.name === 'table_cell') return { ...(src as CellSrc), pm };
      return { ...src, id, pm };
    case 'leaf':
      return { ...src, id, pm };
    case 'container': {
      const box = boxLine(src, pm);
      if (box) {
        const children = rebindChildren(src.children.slice(1), pm, box.headTo, box.headTo);
        return children ? ({ ...src, id, pm, children, headTo: box.headTo, checkbox: box.checkbox } as ContainerSrc) : null;
      }
      const children = rebindChildren(src.children, pm, src.headTo);
      return children ? ({ ...src, id, pm, children } as ContainerSrc) : null;
    }
    case 'list': {
      const children = rebindChildren(src.children, pm, 0);
      return children ? ({ ...src, id, pm, children: children as ContainerSrc[] } as ListSrc) : null;
    }
    case 'table': {
      if (pm.childCount !== src.rows.length) return null;
      const rows: RowSrc[] = [];
      for (let i = 0; i < src.rows.length; i++) {
        const r = rebind(src.rows[i]!, pm.child(i));
        if (!r) return null;
        rows.push(r as RowSrc);
      }
      return { ...src, id, pm, rows } as TableSrc;
    }
    case 'row': {
      if (pm.childCount !== src.cells.length) return null;
      const cells = src.cells.map((c, i) => ({ ...c, pm: pm.child(i) }));
      return { ...src, id, pm, cells } as RowSrc;
    }
  }
}

/**
 * A task item without text in front of its blocks has no GFM encoding: its bytes are a list item whose first block is
 * the paragraph "[ ]" on the marker line (`- [ ]\n  # Title`, as `blockKey` says). That line is the task item's head,
 * its `[ ]` the checkbox: the item's other blocks line up with the task item's nodes, so the printer pairs them with
 * their own bytes (an untouched heading keeps its `# ` or its underline) and the source map puts the caret in them
 * (FR-EDIT-02, FR-EDIT-01).
 */
function boxLine(src: ContainerSrc, pm: PMNode): { headTo: number; checkbox: { from: number; to: number } } | null {
  if (pm.type.name !== 'task_item' || src.pm.type.name !== 'list_item' || src.checkbox || startsWithText(pm)) return null;
  const box = src.children[0];
  if (!box || box.kind !== 'text' || box.phantom || box.pm.type.name !== 'paragraph' || !/^\[[ xX]\]$/.test(box.pm.textContent)) return null;
  // On the marker line, written as the three characters of a checkbox.
  if (box.from !== src.headTo || box.cFrom !== 0 || box.cTo !== 3) return null;
  const from = box.from + box.cFrom;
  return { headTo: box.from + box.cTo, checkbox: { from, to: from + 3 } };
}

function rebindChildren(srcs: readonly SrcNode[], pm: PMNode, headTo: number, start?: number): SrcNode[] | null {
  const out: SrcNode[] = [];
  let k = 0;
  let pos = start ?? (srcs.length && !isPhantomSrc(srcs[0]!) ? srcs[0]!.from : headTo);
  for (let i = 0; i < pm.childCount; i++) {
    const c = pm.child(i);
    const s = srcs[k];
    if (isEmptyParagraph(c) && (!s || !isPhantomSrc(s))) {
      const pid = (c.attrs['blockId'] as string | null) ?? newBlockId();
      const ph: TextSrc = { kind: 'text', id: pid, pm: c, from: pos, to: pos, cFrom: 0, cTo: 0, atoms: [], phantom: true };
      out.push(ph);
      continue;
    }
    if (!s) return null;
    const r = rebind(s, c);
    if (!r) return null;
    out.push(r);
    pos = s.to;
    k++;
  }
  // Source children without a ProseMirror node (should not happen after a key match).
  while (k < srcs.length) {
    if (!isPhantomSrc(srcs[k]!)) return null;
    k++;
  }
  return out;
}

function isPhantomSrc(s: SrcNode): boolean {
  return s.kind === 'text' && s.phantom === true;
}
