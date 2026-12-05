import type { Node as PMNode, NodeType } from 'prosemirror-model';
import { Fragment } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import { canJoin, canSplit, findWrapping, liftTarget } from 'prosemirror-transform';
import fc from 'fast-check';
import { schema } from './helpers';

/**
 * Random ProseMirror operations for the property tests (S-1): type/delete text, toggle marks, split/join blocks,
 * change heading level, insert/delete/move list items, table cell edits (cells are textblocks), wrap/unwrap
 * blockquotes, plus what the editor's commands do: insert fresh blocks of every node type (top level and nested),
 * delete and move blocks, change attributes (task checkbox, tight, start, code language, heading style, alert type,
 * column alignment, raw source, image alt, math, details summary), convert list types, insert/delete table rows and
 * columns and insert inline atoms.
 */

export const BLOCK_KINDS = [
  'paragraph',
  'heading',
  'bullet',
  'ordered',
  'task',
  'quote',
  'alert',
  'code',
  'mermaid',
  'mathDollar',
  'mathFence',
  'hr',
  'table',
  'details',
  'raw',
  'footnote',
] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

export const INLINE_KINDS = ['image', 'math', 'footnoteRef', 'hardBreak', 'html'] as const;
export type InlineKind = (typeof INLINE_KINDS)[number];

export type Op =
  | { readonly k: 'type'; readonly n: number; readonly at: number; readonly text: string }
  | { readonly k: 'delete'; readonly n: number; readonly at: number; readonly len: number }
  | {
      readonly k: 'mark';
      readonly n: number;
      readonly at: number;
      readonly len: number;
      readonly mark: 'em' | 'strong' | 'code' | 'strike' | 'link';
      readonly add: boolean;
    }
  | { readonly k: 'split'; readonly n: number; readonly at: number }
  | { readonly k: 'join'; readonly n: number }
  | { readonly k: 'heading'; readonly n: number; readonly level: number; readonly keepId: boolean }
  | { readonly k: 'item'; readonly n: number; readonly action: 'insert' | 'delete' | 'up' | 'down'; readonly text: string }
  | { readonly k: 'wrap'; readonly n: number }
  | { readonly k: 'unwrap'; readonly n: number }
  | { readonly k: 'insertBlock'; readonly n: number; readonly at: number; readonly kind: BlockKind; readonly nested: boolean; readonly text: string }
  | { readonly k: 'deleteBlock'; readonly n: number; readonly nested: boolean }
  | { readonly k: 'moveBlock'; readonly n: number; readonly to: number }
  | { readonly k: 'attr'; readonly n: number; readonly v: number }
  | { readonly k: 'listType'; readonly n: number }
  | { readonly k: 'tableRow'; readonly n: number; readonly at: number; readonly insert: boolean }
  | { readonly k: 'tableCol'; readonly n: number; readonly at: number; readonly insert: boolean }
  | { readonly k: 'inline'; readonly n: number; readonly at: number; readonly kind: InlineKind };

const CHARS = [...'ab #*_`[]()!<>&|~-+.:$\\1 =\n'];
const special = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 6 }).map((a) => a.join('').replace(/\n/g, ' '));
const plain = fc.array(fc.constantFrom(...'abcdefgh xyz'), { minLength: 1, maxLength: 8 }).map((a) => a.join(''));

export const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ k: fc.constant('type' as const), n: fc.nat(), at: fc.nat(), text: fc.oneof(special, plain) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('delete' as const), n: fc.nat(), at: fc.nat(), len: fc.integer({ min: 1, max: 8 }) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('mark' as const),
      n: fc.nat(),
      at: fc.nat(),
      len: fc.integer({ min: 1, max: 10 }),
      mark: fc.constantFrom('em' as const, 'strong' as const, 'code' as const, 'strike' as const, 'link' as const),
      add: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('split' as const), n: fc.nat(), at: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('join' as const), n: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('heading' as const), n: fc.nat(), level: fc.integer({ min: 0, max: 6 }), keepId: fc.boolean() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('item' as const),
      n: fc.nat(),
      action: fc.constantFrom('insert' as const, 'delete' as const, 'up' as const, 'down' as const),
      text: plain,
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('wrap' as const), n: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('unwrap' as const), n: fc.nat() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('insertBlock' as const),
      n: fc.nat(),
      at: fc.nat(),
      kind: fc.constantFrom(...BLOCK_KINDS),
      nested: fc.boolean(),
      text: plain,
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('deleteBlock' as const), n: fc.nat(), nested: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('moveBlock' as const), n: fc.nat(), to: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('attr' as const), n: fc.nat(), v: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('listType' as const), n: fc.nat() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('tableRow' as const), n: fc.nat(), at: fc.nat(), insert: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('tableCol' as const), n: fc.nat(), at: fc.nat(), insert: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('inline' as const), n: fc.nat(), at: fc.nat(), kind: fc.constantFrom(...INLINE_KINDS) }) },
);

/** A fresh block as the editor's slash menu or paste would create it (no block ids: printed in repo style). */
export function freshBlock(kind: BlockKind, text: string): PMNode {
  const s = schema;
  const n = s.nodes;
  const t = text.trim() === '' ? 'text' : text;
  const para = (x: string = t): PMNode => n['paragraph']!.create(null, s.text(x));
  switch (kind) {
    case 'paragraph':
      return n['paragraph']!.create(null, [
        s.text(`${t} `),
        s.text('em', [s.marks['em']!.create()]),
        s.text(' and '),
        s.text('bold', [s.marks['strong']!.create()]),
      ]);
    case 'heading':
      return n['heading']!.create({ level: 2 }, s.text(t));
    case 'bullet':
      return n['bullet_list']!.create(null, [n['list_item']!.create(null, para()), n['list_item']!.create(null, para('second'))]);
    case 'ordered':
      return n['ordered_list']!.create({ start: 3 }, [n['list_item']!.create(null, para()), n['list_item']!.create(null, para('next'))]);
    case 'task':
      return n['bullet_list']!.create(null, [n['task_item']!.create({ checked: true }, para()), n['task_item']!.create({ checked: false }, para('todo'))]);
    case 'quote':
      return n['blockquote']!.create(null, para());
    case 'alert':
      return n['alert']!.create({ alertType: 'TIP' }, para());
    case 'code':
      return n['code_block']!.create({ info: 'ts' }, s.text(`const x = 1;\n\`\`\`\n${t}`));
    case 'mermaid':
      return n['mermaid']!.create(null, s.text('flowchart LR\n  a --> b'));
    case 'mathDollar':
      return n['math_block']!.create({ syntax: 'dollar' }, s.text('x^2 + y^2'));
    case 'mathFence':
      return n['math_block']!.create({ syntax: 'fence' }, s.text('\\frac{a}{b}'));
    case 'hr':
      return n['horizontal_rule']!.create();
    case 'table': {
      const cell = (type: 'table_header' | 'table_cell', x: string, align: string | null): PMNode => n[type]!.create({ align }, x ? s.text(x) : null);
      return n['table']!.create(null, [
        n['table_row']!.create(null, [cell('table_header', 'Name', null), cell('table_header', 'Value', 'center')]),
        n['table_row']!.create(null, [cell('table_cell', t, null), cell('table_cell', '', 'center')]),
      ]);
    }
    case 'details':
      return n['details']!.create({ summary: 'More' }, para());
    case 'raw':
      return n['raw_block']!.create({ source: '<div align="center">\n  <b>x</b>\n</div>', kind: 'html', label: 'HTML' });
    case 'footnote':
      return n['footnote_definition']!.create({ label: 'fresh' }, para());
  }
}

function freshInline(kind: InlineKind): PMNode {
  const n = schema.nodes;
  switch (kind) {
    case 'image':
      return n['image']!.create({ src: 'img/new logo.png', alt: 'New [logo]', title: null });
    case 'math':
      return n['math_inline']!.create({ tex: 'a+b' });
    case 'footnoteRef':
      return n['footnote_ref']!.create({ label: '1' });
    case 'hardBreak':
      return n['hard_break']!.create();
    case 'html':
      return n['raw_inline']!.create({ source: '<kbd>K</kbd>', kind: 'html', label: 'HTML' });
  }
}

const CONTAINERS = new Set(['blockquote', 'alert', 'list_item', 'task_item', 'details', 'footnote_definition']);

interface Found {
  readonly node: PMNode;
  readonly pos: number;
  readonly depth: number;
  readonly parent: PMNode;
}

function collect(doc: PMNode, pred: (n: PMNode, parent: PMNode) => boolean): Found[] {
  const out: Found[] = [];
  const walk = (node: PMNode, pos: number, depth: number): void => {
    node.forEach((child, off) => {
      const p = pos + off;
      if (pred(child, node)) out.push({ node: child, pos: p, depth: depth + 1, parent: node });
      if (!child.isLeaf) walk(child, p + 1, depth + 1);
    });
  };
  walk(doc, 0, 0);
  return out;
}

const isInlineTextblock = (n: PMNode): boolean => n.isTextblock && !n.type.spec.code;

/** Applies `op` to the transaction; returns a label or `null` when the op does not apply. */
export function applyOp(tr: Transaction, op: Op): string | null {
  const doc = tr.doc;
  switch (op.k) {
    case 'type': {
      const tbs = collect(doc, (n) => n.isTextblock);
      if (!tbs.length) return null;
      const t = tbs[op.n % tbs.length]!;
      const at = t.pos + 1 + (op.at % (t.node.content.size + 1));
      tr.insertText(t.node.type.spec.code ? op.text : op.text, at);
      return `type(${t.node.type.name})`;
    }
    case 'delete': {
      const tbs = collect(doc, (n) => n.isTextblock && n.content.size > 0);
      if (!tbs.length) return null;
      const t = tbs[op.n % tbs.length]!;
      const from = t.pos + 1 + (op.at % t.node.content.size);
      const to = Math.min(from + op.len, t.pos + 1 + t.node.content.size);
      tr.delete(from, to);
      return `delete(${t.node.type.name})`;
    }
    case 'mark': {
      const tbs = collect(doc, (n) => isInlineTextblock(n) && n.content.size > 0);
      if (!tbs.length) return null;
      const t = tbs[op.n % tbs.length]!;
      const from = t.pos + 1 + (op.at % t.node.content.size);
      const to = Math.min(from + op.len, t.pos + 1 + t.node.content.size);
      const type = schema.marks[op.mark]!;
      const mark = op.mark === 'link' ? type.create({ href: `https://example.com/${op.at % 7}` }) : type.create();
      if (op.add) tr.addMark(from, to, mark);
      else tr.removeMark(from, to, type);
      return `${op.add ? 'add' : 'remove'}-${op.mark}`;
    }
    case 'split': {
      const tbs = collect(doc, (n) => isInlineTextblock(n) && n.type.name !== 'table_cell' && n.type.name !== 'table_header');
      if (!tbs.length) return null;
      const t = tbs[op.n % tbs.length]!;
      const at = t.pos + 1 + (op.at % (t.node.content.size + 1));
      const inItem = t.parent.type.name === 'list_item' || t.parent.type.name === 'task_item';
      const $at = doc.resolve(at);
      if (inItem && $at.depth >= 2 && canSplit(doc, at, 2)) {
        tr.split(at, 2);
        return 'split-item';
      }
      if (!canSplit(doc, at)) return null;
      tr.split(at);
      return 'split';
    }
    case 'join': {
      const joins: number[] = [];
      doc.descendants((node, pos) => {
        if (!node.isLeaf && node.childCount > 1) {
          let p = pos + 1;
          node.forEach((c, _o, i) => {
            if (i > 0 && canJoin(doc, p)) joins.push(p);
            p += c.nodeSize;
          });
        }
        return true;
      });
      // Top level.
      let p = 0;
      doc.forEach((c, _o, i) => {
        if (i > 0 && canJoin(doc, p)) joins.push(p);
        p += c.nodeSize;
      });
      if (!joins.length) return null;
      tr.join(joins[op.n % joins.length]!);
      return 'join';
    }
    case 'heading': {
      const tbs = collect(doc, (n) => n.type.name === 'paragraph' || n.type.name === 'heading');
      if (!tbs.length) return null;
      const t = tbs[op.n % tbs.length]!;
      const attrs = op.keepId ? { blockId: t.node.attrs['blockId'] } : {};
      if (op.level === 0) {
        if (t.node.type.name === 'paragraph') return null;
        tr.setNodeMarkup(t.pos, schema.nodes['paragraph'], attrs);
        return 'heading->p';
      }
      if (t.node.type.name === 'heading') tr.setNodeMarkup(t.pos, undefined, { ...t.node.attrs, level: op.level, ...attrs });
      else tr.setNodeMarkup(t.pos, schema.nodes['heading'], { ...attrs, level: op.level });
      return 'heading';
    }
    case 'item': {
      const items = collect(doc, (n) => n.type.name === 'list_item' || n.type.name === 'task_item');
      if (!items.length) return null;
      const it = items[op.n % items.length]!;
      const list = it.parent;
      const $pos = doc.resolve(it.pos);
      const index = $pos.index();
      switch (op.action) {
        case 'insert': {
          const p = schema.nodes['paragraph']!.create(null, schema.text(op.text));
          const type = it.node.type as NodeType;
          const node = type.create(type.name === 'task_item' ? { checked: false } : null, p);
          tr.insert(it.pos + it.node.nodeSize, node);
          return 'item-insert';
        }
        case 'delete':
          if (list.childCount < 2) return null;
          tr.delete(it.pos, it.pos + it.node.nodeSize);
          return 'item-delete';
        case 'up': {
          if (index === 0) return null;
          const prev = list.child(index - 1);
          const start = it.pos - prev.nodeSize;
          tr.replaceWith(start, it.pos + it.node.nodeSize, Fragment.from([it.node, prev]));
          return 'item-up';
        }
        case 'down': {
          if (index >= list.childCount - 1) return null;
          const next = list.child(index + 1);
          tr.replaceWith(it.pos, it.pos + it.node.nodeSize + next.nodeSize, Fragment.from([next, it.node]));
          return 'item-down';
        }
      }
      return null;
    }
    case 'wrap': {
      const blocks: number[] = [];
      let p = 0;
      doc.forEach((c) => {
        if (c.type.name !== 'front_matter') blocks.push(p);
        p += c.nodeSize;
      });
      if (!blocks.length) return null;
      const start = blocks[op.n % blocks.length]!;
      const node = doc.nodeAt(start)!;
      const range = doc.resolve(start + 1).blockRange(doc.resolve(start + node.nodeSize - 1));
      if (!range) return null;
      const wrapping = findWrapping(range, schema.nodes['blockquote']!);
      if (!wrapping) return null;
      tr.wrap(range, wrapping);
      return 'wrap';
    }
    case 'unwrap': {
      const quotes = collect(doc, (n) => n.type.name === 'blockquote');
      if (!quotes.length) return null;
      const q = quotes[op.n % quotes.length]!;
      const first = q.pos + 1;
      const last = q.pos + q.node.nodeSize - 1;
      const range = doc.resolve(first + 1).blockRange(doc.resolve(last - 1));
      if (!range) return null;
      const target = liftTarget(range);
      if (target === null) return null;
      tr.lift(range, target);
      return 'unwrap';
    }
    case 'insertBlock': {
      const node = freshBlock(op.kind, op.text);
      if (op.nested) {
        const cs = collect(doc, (n) => CONTAINERS.has(n.type.name));
        if (!cs.length) return null;
        const c = cs[op.n % cs.length]!;
        const idx = op.at % (c.node.childCount + 1);
        let p = c.pos + 1;
        for (let i = 0; i < idx; i++) p += c.node.child(i).nodeSize;
        if (!c.node.canReplace(idx, idx, Fragment.from(node))) return null;
        tr.insert(p, node);
        return `insert-${op.kind}-nested`;
      }
      const tops = topLevel(doc);
      const firstIdx = doc.firstChild?.type.name === 'front_matter' ? 1 : 0;
      const idx = firstIdx + (op.at % (tops.length - firstIdx + 1));
      const p = idx < tops.length ? tops[idx]!.pos : doc.content.size;
      tr.insert(p, node);
      return `insert-${op.kind}`;
    }
    case 'deleteBlock': {
      if (op.nested) {
        const cs = collect(doc, (n) => CONTAINERS.has(n.type.name) && n.childCount > 1);
        if (!cs.length) return null;
        const c = cs[op.n % cs.length]!;
        const idx = op.n % c.node.childCount;
        let p = c.pos + 1;
        for (let i = 0; i < idx; i++) p += c.node.child(i).nodeSize;
        tr.delete(p, p + c.node.child(idx).nodeSize);
        return 'delete-nested-block';
      }
      const tops = topLevel(doc).filter((t) => t.node.type.name !== 'front_matter');
      if (tops.length < 2) return null;
      const t = tops[op.n % tops.length]!;
      tr.delete(t.pos, t.pos + t.node.nodeSize);
      return 'delete-block';
    }
    case 'moveBlock': {
      const tops = topLevel(doc).filter((t) => t.node.type.name !== 'front_matter');
      if (tops.length < 2) return null;
      const from = tops[op.n % tops.length]!;
      const to = tops[op.to % tops.length]!;
      if (from === to) return null;
      // Moving up lands before `to`, moving down after it (the editor's moveBlock / drag and drop).
      tr.delete(from.pos, from.pos + from.node.nodeSize);
      tr.insert(to.pos < from.pos ? to.pos : tr.mapping.map(to.pos + to.node.nodeSize), from.node);
      return 'move-block';
    }
    case 'attr':
      return applyAttr(tr, op.n, op.v);
    case 'listType': {
      const lists = collect(doc, (n) => n.type.name === 'bullet_list' || n.type.name === 'ordered_list');
      if (!lists.length) return null;
      const l = lists[op.n % lists.length]!;
      const other = l.node.type.name === 'bullet_list' ? schema.nodes['ordered_list']! : schema.nodes['bullet_list']!;
      tr.setNodeMarkup(l.pos, other, { blockId: l.node.attrs['blockId'], tight: l.node.attrs['tight'] });
      return 'list-type';
    }
    case 'tableRow': {
      const tables = collect(doc, (n) => n.type.name === 'table');
      if (!tables.length) return null;
      const t = tables[op.n % tables.length]!;
      const rows = t.node.childCount;
      if (op.insert) {
        const idx = 1 + (op.at % rows);
        const header = t.node.child(0);
        const cells: PMNode[] = [];
        header.forEach((h) => cells.push(schema.nodes['table_cell']!.create({ align: h.attrs['align'] }, op.at % 2 ? schema.text(`r${op.at % 9}`) : null)));
        let p = t.pos + 1;
        for (let i = 0; i < idx; i++) p += t.node.child(i).nodeSize;
        tr.insert(p, schema.nodes['table_row']!.create(null, cells));
        return 'table-row-insert';
      }
      if (rows < 2) return null;
      const idx = 1 + (op.at % (rows - 1));
      let p = t.pos + 1;
      for (let i = 0; i < idx; i++) p += t.node.child(i).nodeSize;
      tr.delete(p, p + t.node.child(idx).nodeSize);
      return 'table-row-delete';
    }
    case 'tableCol': {
      const tables = collect(doc, (n) => n.type.name === 'table');
      if (!tables.length) return null;
      const t = tables[op.n % tables.length]!;
      const cols = t.node.child(0).childCount;
      if (!op.insert && cols < 2) return null;
      const col = op.insert ? op.at % (cols + 1) : op.at % cols;
      // Rows from the last to the first, cells by position (positions before the change stay valid).
      const rowPos: number[] = [];
      let p = t.pos + 1;
      t.node.forEach((row) => {
        rowPos.push(p);
        p += row.nodeSize;
      });
      for (let r = t.node.childCount - 1; r >= 0; r--) {
        const row = t.node.child(r);
        let cp = rowPos[r]! + 1;
        for (let c = 0; c < Math.min(col, row.childCount); c++) cp += row.child(c).nodeSize;
        if (op.insert) {
          const type = r === 0 ? schema.nodes['table_header']! : schema.nodes['table_cell']!;
          tr.insert(cp, type.create({ align: null }, r === 0 ? schema.text('New') : null));
        } else if (col < row.childCount) tr.delete(cp, cp + row.child(col).nodeSize);
      }
      return op.insert ? 'table-col-insert' : 'table-col-delete';
    }
    case 'inline': {
      const tbs = collect(doc, (n) => isInlineTextblock(n));
      if (!tbs.length) return null;
      const t = tbs[op.n % tbs.length]!;
      const node = freshInline(op.kind);
      if (!t.node.type.contentMatch.matchType(node.type)) return null;
      const at = t.pos + 1 + (op.at % (t.node.content.size + 1));
      tr.insert(at, node);
      return `inline-${op.kind}`;
    }
  }
}

function topLevel(doc: PMNode): { node: PMNode; pos: number }[] {
  const out: { node: PMNode; pos: number }[] = [];
  doc.forEach((node, pos) => out.push({ node, pos }));
  return out;
}

const ALERTS = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'];
const ALIGNS = [null, 'left', 'center', 'right'];

/** Changes one attribute of a random node that has one worth changing. */
function applyAttr(tr: Transaction, n: number, v: number): string | null {
  const doc = tr.doc;
  const targets = collect(doc, (node) =>
    ['task_item', 'bullet_list', 'ordered_list', 'code_block', 'heading', 'alert', 'table_header', 'raw_block', 'details', 'image', 'math_inline'].includes(
      node.type.name,
    ),
  );
  if (!targets.length) return null;
  const t = targets[n % targets.length]!;
  const a = t.node.attrs;
  switch (t.node.type.name) {
    case 'task_item':
      tr.setNodeMarkup(t.pos, undefined, { ...a, checked: !a['checked'] });
      return 'attr-checked';
    case 'bullet_list':
      tr.setNodeMarkup(t.pos, undefined, { ...a, tight: !a['tight'] });
      return 'attr-tight';
    case 'ordered_list':
      if (v % 2) tr.setNodeMarkup(t.pos, undefined, { ...a, tight: !a['tight'] });
      else tr.setNodeMarkup(t.pos, undefined, { ...a, start: v % 12 });
      return v % 2 ? 'attr-tight' : 'attr-start';
    case 'code_block':
      tr.setNodeMarkup(t.pos, undefined, { ...a, info: ['', 'js', 'python title="x.py"', 'mermaid', 'math'][v % 5] });
      return 'attr-info';
    case 'heading':
      tr.setNodeMarkup(t.pos, undefined, { ...a, style: a['style'] === 'setext' ? 'atx' : 'setext' });
      return 'attr-heading-style';
    case 'alert':
      tr.setNodeMarkup(t.pos, undefined, { ...a, alertType: ALERTS[v % ALERTS.length] });
      return 'attr-alert';
    case 'table_header': {
      // Column alignment: the header cell and every body cell of the column.
      const $pos = doc.resolve(t.pos);
      const col = $pos.index();
      const table = $pos.node($pos.depth - 1);
      const tablePos = $pos.before($pos.depth - 1);
      const align = ALIGNS[v % ALIGNS.length];
      let rp = tablePos + 1;
      table.forEach((row) => {
        let cp = rp + 1;
        row.forEach((cell, _o, c) => {
          if (c === col) tr.setNodeMarkup(cp, undefined, { ...cell.attrs, align });
          cp += cell.nodeSize;
        });
        rp += row.nodeSize;
      });
      return 'attr-align';
    }
    case 'raw_block':
      tr.setNodeMarkup(t.pos, undefined, { ...a, source: `${String(a['source'])}${v % 2 ? '\n<!-- edited -->' : ' x'}` });
      return 'attr-raw-source';
    case 'details':
      tr.setNodeMarkup(t.pos, undefined, { ...a, summary: `Summary ${v % 5}` });
      return 'attr-summary';
    case 'image':
      tr.setNodeMarkup(t.pos, undefined, { ...a, alt: `alt ${v % 7}` });
      return 'attr-alt';
    case 'math_inline':
      tr.setNodeMarkup(t.pos, undefined, { ...a, tex: `x_${v % 9}` });
      return 'attr-tex';
  }
  return null;
}
