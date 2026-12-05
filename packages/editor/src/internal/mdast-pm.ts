import type { Nodes, PhrasingContent, Root, RootContent, Table } from 'mdast';
import { Fragment, Slice, type Mark, type Node as PMNode, type Schema } from 'prosemirror-model';
import { MARK, NODE } from '@gitedit/md-bridge';

/**
 * mdast (from the paste pipeline) → a ProseMirror slice of md-bridge's schema. New nodes carry no ids and no style
 * attributes, so the printer writes them in the repo style and escapes text where needed (FR-EDIT-03, FR-EDIT-11).
 */

interface Ctx {
  readonly schema: Schema;
  /** Inside a table cell or heading: no hard breaks. */
  readonly noBreaks: boolean;
}

function textNodes(schema: Schema, value: string, marks: readonly Mark[]): PMNode[] {
  if (!value) return [];
  return [schema.text(value, marks as Mark[])];
}

/** The inline content of a textblock: trimmed at the textblock's edges only (FR-EDIT-11). */
function inline(nodes: readonly PhrasingContent[] | readonly Nodes[], marks: readonly Mark[], ctx: Ctx): PMNode[] {
  return mergeText(trimEdges(mergeText(hoistEdgeSpaces(mergeText(inlineNodes(nodes, marks, ctx))))));
}

/** Marks whose text can not start or end with a space in Markdown (`**Bold **text` is no emphasis). */
const FLANKED: ReadonlySet<string> = new Set([MARK.em, MARK.strong, MARK.strike, MARK.link]);

/** The flanked marks of `n` that `other` (the neighbour on one side) does not carry: they start or end at `n`. */
function edgeMarks(n: PMNode, other: PMNode | undefined): readonly Mark[] {
  return n.marks.filter((m) => FLANKED.has(m.type.name) && !(other && m.isInSet(other.marks)));
}

/**
 * Spaces at the edges of bold, italic, struck-through or linked text (`<b>Bold </b>text`) move out of the marks that
 * start or end there, so the words stay apart and the Markdown stays valid; the paste dropped them before.
 */
function hoistEdgeSpaces(nodes: readonly PMNode[]): PMNode[] {
  const out: PMNode[] = [];
  nodes.forEach((n, i) => {
    const before = n.isText ? edgeMarks(n, nodes[i - 1]) : [];
    const after = n.isText ? edgeMarks(n, nodes[i + 1]) : [];
    if (!before.length && !after.length) {
      out.push(n);
      return;
    }
    // Each side on its own: a node that is only spaces belongs to whichever side is a mark edge (`<a><b>x</b> </a>`).
    const text = n.text!;
    const lead = before.length ? /^\s*/.exec(text)![0] : '';
    let end = text.length;
    if (after.length) while (end > lead.length && /\s/.test(text[end - 1]!)) end--;
    const trail = text.slice(end);
    const core = text.slice(lead.length, end);
    const schema = n.type.schema;
    const without = (gone: readonly Mark[]) => n.marks.filter((x) => !gone.includes(x));
    if (!core) {
      out.push(schema.text(' ', without([...before, ...after])));
      return;
    }
    if (lead) out.push(schema.text(lead.replace(/\s+/g, ' '), without(before)));
    out.push(schema.text(core, n.marks));
    if (trail) out.push(schema.text(trail.replace(/\s+/g, ' '), without(after)));
  });
  return out;
}

function inlineNodes(nodes: readonly PhrasingContent[] | readonly Nodes[], marks: readonly Mark[], ctx: Ctx): PMNode[] {
  const s = ctx.schema;
  const out: PMNode[] = [];
  for (const n of nodes as Nodes[]) {
    switch (n.type) {
      case 'text':
        out.push(...textNodes(s, n.value.replace(/[ \t]*\n[ \t]*/g, ' '), marks));
        break;
      case 'emphasis':
        out.push(...inlineNodes(n.children, s.marks[MARK.em]!.create().addToSet(marks as Mark[]), ctx));
        break;
      case 'strong':
        out.push(...inlineNodes(n.children, s.marks[MARK.strong]!.create().addToSet(marks as Mark[]), ctx));
        break;
      case 'delete':
        out.push(...inlineNodes(n.children, s.marks[MARK.strike]!.create().addToSet(marks as Mark[]), ctx));
        break;
      case 'inlineCode':
        out.push(...textNodes(s, n.value.replace(/\n/g, ' '), s.marks[MARK.code]!.create().addToSet(marks.filter((m) => m.type.name !== MARK.code) as Mark[])));
        break;
      case 'link': {
        const link = s.marks[MARK.link]!.create({ href: n.url, title: n.title ?? null, kind: null, ref: null });
        out.push(...inlineNodes(n.children, link.addToSet(marks.filter((m) => m.type.name !== MARK.link) as Mark[]), ctx));
        break;
      }
      case 'image':
        out.push(
          s.nodes[NODE.image]!.create({ src: n.url, alt: n.alt ?? '', title: n.title ?? null }, null, marks.filter((m) => m.type.name === MARK.link) as Mark[]),
        );
        break;
      case 'break':
        if (ctx.noBreaks) out.push(...textNodes(s, ' ', marks));
        else out.push(s.nodes[NODE.hardBreak]!.create());
        break;
      case 'inlineMath':
        out.push(s.nodes[NODE.mathInline]!.create({ tex: n.value }));
        break;
      case 'html':
      case 'footnoteReference':
        break;
      default:
        if ('children' in n) out.push(...inlineNodes(n.children as PhrasingContent[], marks, ctx));
        else if ('value' in n && typeof n.value === 'string') out.push(...textNodes(s, n.value, marks));
    }
  }
  return out;
}

function mergeText(nodes: PMNode[]): PMNode[] {
  const out: PMNode[] = [];
  for (const n of nodes) {
    const last = out[out.length - 1];
    if (last && last.isText && n.isText && last.sameMarkup(n)) out[out.length - 1] = last.type.schema.text(last.text! + n.text!, last.marks);
    else out.push(n);
  }
  return out;
}

/** Whitespace at the edges of a textblock and hard breaks there have no Markdown encoding: drop them. */
function trimEdges(nodes: PMNode[]): PMNode[] {
  const out = [...nodes];
  while (out.length && (out[0]!.type.name === NODE.hardBreak || (out[0]!.isText && !out[0]!.text!.trim()))) out.shift();
  while (out.length && (out[out.length - 1]!.type.name === NODE.hardBreak || (out[out.length - 1]!.isText && !out[out.length - 1]!.text!.trim()))) out.pop();
  if (out[0]?.isText) {
    const t = out[0].text!.replace(/^\s+/, '');
    out[0] = out[0].type.schema.text(t, out[0].marks);
  }
  const last = out[out.length - 1];
  if (last?.isText) out[out.length - 1] = last.type.schema.text(last.text!.replace(/\s+$/, ''), last.marks);
  return out;
}

const PHRASING = new Set([
  'text',
  'emphasis',
  'strong',
  'delete',
  'inlineCode',
  'link',
  'image',
  'break',
  'html',
  'inlineMath',
  'linkReference',
  'imageReference',
  'footnoteReference',
]);

function paragraph(schema: Schema, content: PMNode[]): PMNode {
  return schema.nodes[NODE.paragraph]!.create(null, content);
}

function blocks(nodes: readonly RootContent[], ctx: Ctx): PMNode[] {
  const s = ctx.schema;
  const out: PMNode[] = [];
  let run: RootContent[] = [];
  const flush = () => {
    if (!run.length) return;
    const content = inline(run as PhrasingContent[], [], ctx);
    if (content.length) out.push(paragraph(s, content));
    run = [];
  };
  for (const n of nodes) {
    if (PHRASING.has(n.type)) {
      run.push(n);
      continue;
    }
    flush();
    switch (n.type) {
      case 'paragraph': {
        const content = inline(n.children, [], ctx);
        if (content.length) out.push(paragraph(s, content));
        break;
      }
      case 'heading': {
        const content = inline(n.children, [], { ...ctx, noBreaks: true });
        out.push(s.nodes[NODE.heading]!.create({ level: Math.min(6, Math.max(1, n.depth)) }, content));
        break;
      }
      case 'blockquote': {
        const inner = blocks(n.children, ctx);
        out.push(s.nodes[NODE.blockquote]!.create(null, inner.length ? inner : [paragraph(s, [])]));
        break;
      }
      case 'list': {
        const items = n.children.map((item) => {
          const inner = blocks(item.children, ctx);
          const content = inner.length ? inner : [paragraph(s, [])];
          if (typeof item.checked === 'boolean') return s.nodes[NODE.taskItem]!.create({ checked: item.checked }, content);
          return s.nodes[NODE.listItem]!.create(null, content);
        });
        if (!items.length) break;
        const tight = !n.spread && n.children.every((i) => !i.spread);
        if (n.ordered) out.push(s.nodes[NODE.orderedList]!.create({ start: n.start ?? 1, tight }, items));
        else out.push(s.nodes[NODE.bulletList]!.create({ tight }, items));
        break;
      }
      case 'code': {
        const lang = (n.lang ?? '').trim();
        const text = n.value.replace(/\n+$/, '');
        const content = text ? s.text(text) : null;
        if (lang === 'mermaid') out.push(s.nodes[NODE.mermaid]!.create({ info: 'mermaid' }, content));
        else if (lang === 'math') out.push(s.nodes[NODE.mathBlock]!.create({ syntax: 'dollar' }, content));
        else out.push(s.nodes[NODE.codeBlock]!.create({ info: lang + (n.meta ? ` ${n.meta}` : '') }, content));
        break;
      }
      case 'math':
        out.push(s.nodes[NODE.mathBlock]!.create({ syntax: 'dollar' }, n.value ? s.text(n.value) : null));
        break;
      case 'thematicBreak':
        out.push(s.nodes[NODE.horizontalRule]!.create());
        break;
      case 'table':
        out.push(table(n, ctx));
        break;
      case 'html':
      case 'definition':
      case 'footnoteDefinition':
      case 'yaml':
        break;
      default:
        if ('children' in n) out.push(...blocks((n as { children: RootContent[] }).children, ctx));
    }
  }
  flush();
  return out;
}

function table(n: Table, ctx: Ctx): PMNode {
  const s = ctx.schema;
  // `hast-util-to-mdast` adds an empty header row to tables without `<th>` (spreadsheets): their first row is the header.
  const source = n.children.length > 1 && n.children[0]!.children.every((c) => c.children.length === 0) ? n.children.slice(1) : n.children;
  const cols = Math.max(1, ...source.map((r) => r.children.length));
  const rows = source.map((row, r) => {
    const cells: PMNode[] = [];
    for (let c = 0; c < cols; c++) {
      const cell = row.children[c];
      const content = cell ? cellContent(cell.children as readonly RootContent[], ctx) : [];
      const align = n.align?.[c] ?? null;
      cells.push(s.nodes[r === 0 ? NODE.tableHeader : NODE.tableCell]!.create({ align }, content));
    }
    return s.nodes[NODE.tableRow]!.create(null, cells);
  });
  if (rows.length === 1)
    rows.push(
      s.nodes[NODE.tableRow]!.create(
        null,
        Array.from({ length: cols }, () => s.nodes[NODE.tableCell]!.create({ align: n.align?.[0] ?? null })),
      ),
    );
  return s.nodes[NODE.table]!.create(null, rows);
}

/**
 * A cell holds one line of inline content. Blocks in it (HTML cells with paragraphs, divs or lists) are converted one
 * by one and joined with a space, so their words stay apart (FR-EDIT-06, FR-EDIT-11).
 */
function cellContent(children: readonly RootContent[], ctx: Ctx): PMNode[] {
  const inCell = { ...ctx, noBreaks: true };
  if (children.every((c) => PHRASING.has(c.type))) return inline(children, [], inCell).filter((x) => x.type.name !== NODE.hardBreak);
  return inlineOf(Fragment.from(blocks(children, inCell)), ctx.schema);
}

/**
 * The inline content of `content` for a place that holds one line of inline content only (a table cell): each
 * textblock's content in order with one space between blocks, a hard break as a space, a code block's text on one line;
 * other leaf blocks have no inline form and are dropped (FR-EDIT-06, FR-EDIT-11).
 */
export function inlineOf(content: Fragment, schema: Schema): PMNode[] {
  const lines: PMNode[][] = [];
  const line = (nodes: PMNode[]) => {
    const trimmed = trimEdges(mergeText(nodes));
    if (trimmed.length) lines.push(trimmed);
  };
  const visit = (n: PMNode) => {
    if (n.isTextblock && n.type.spec.code) line(textNodes(schema, n.textContent.replace(/\s+/g, ' '), []));
    else if (n.isTextblock) line(inlineParts(n.content, schema));
    else if (!n.isLeaf) n.forEach(visit);
  };
  if (content.firstChild?.isInline) line(inlineParts(content, schema));
  else content.forEach(visit);
  const out: PMNode[] = [];
  for (const l of lines) {
    if (out.length) out.push(schema.text(' '));
    out.push(...l);
  }
  return mergeText(out);
}

function inlineParts(content: Fragment, schema: Schema): PMNode[] {
  const out: PMNode[] = [];
  content.forEach((n) => out.push(n.type.name === NODE.hardBreak ? schema.text(' ') : n));
  return out;
}

/** Converts pasted mdast into a slice (a single paragraph is open, so it flows into the paragraph at the caret). */
export function mdastToSlice(root: Root, schema: Schema): Slice {
  const nodes = blocks(root.children, { schema, noBreaks: false }).filter((n) => {
    try {
      n.check();
      return true;
    } catch {
      return false;
    }
  });
  if (!nodes.length) return Slice.empty;
  const open = nodes.length === 1 && nodes[0]!.type.name === NODE.paragraph ? 1 : 0;
  return new Slice(Fragment.from(nodes), open, open);
}
