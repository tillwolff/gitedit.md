/**
 * Diff nodes → rendered view blocks (Changes.md §2.2.1, Compare.md §2.2): leaves become blocks; a list item becomes
 * one block for its first paragraph plus blocks for its other children; alerts likewise; lists and blockquotes only
 * contribute nesting. Folding of unchanged runs is hierarchical: within every sibling sequence, unchanged nodes next
 * to a change stay visible as context (an unchanged list item shows its first paragraph, the rest folds), everything
 * else collapses into one fold row per run ("1 unchanged code block").
 */
import type {
  BlockAttrs,
  BlockChange,
  DiffNode,
  DiffRun,
  InlineDetail,
  InlineToken,
  LineDetail,
  RenderedDiffBlock,
  SourceWord,
  TableDetail,
  VisualDetail,
} from '../types';

interface Ctx {
  /** List nesting (0 = top-level list). */
  readonly depth: number;
  /** Number of enclosing list items (for blocks other than list items). */
  readonly nest: number;
  readonly quote: number;
  /** Enclosing list attributes per side. */
  readonly list?: { readonly old?: BlockAttrs; readonly new?: BlockAttrs };
}

export const ROOT_CTX: Ctx = { depth: -1, nest: 0, quote: 0 };

export function changeOf(n: DiffNode): BlockChange {
  switch (n.kind) {
    case 'equal':
      return 'same';
    case 'inserted':
      return 'add';
    case 'deleted':
      return 'del';
    case 'modified':
      return 'mod';
    case 'moved':
      return n.move === 'from' ? 'del' : 'add';
  }
}

const NOUN: Record<string, [string, string]> = {
  heading: ['heading', 'headings'],
  paragraph: ['paragraph', 'paragraphs'],
  listItem: ['list item', 'list items'],
  alert: ['alert', 'alerts'],
  code: ['code block', 'code blocks'],
  mermaid: ['diagram', 'diagrams'],
  math: ['formula', 'formulas'],
  table: ['table', 'tables'],
  image: ['image', 'images'],
  raw: ['block', 'blocks'],
  thematicBreak: ['divider', 'dividers'],
};

export function noun(type: string, plural = false): string {
  const n = NOUN[type] ?? ['block', 'blocks'];
  return plural ? n[1] : n[0];
}

function srLabel(type: string, change: BlockChange, moved?: 'from' | 'to'): string | undefined {
  if (change === 'same') return undefined;
  const what = noun(type);
  if (moved === 'from') return `Moved ${what}, old position`;
  if (moved === 'to') return `Moved ${what}, new position`;
  return `${change === 'add' ? 'Inserted' : change === 'del' ? 'Deleted' : 'Changed'} ${what}`;
}

const runOp = (op: InlineToken['op']): DiffRun['op'] => (op === 'insert' ? 'add' : op === 'delete' ? 'del' : '');

function runKind(t: { atom?: InlineToken['atom']; marks: InlineToken['marks'] }): DiffRun['kind'] {
  if (t.atom) return t.atom;
  if (t.marks.includes('link')) return 'link';
  if (t.marks.includes('strong')) return 'strong';
  if (t.marks.includes('em')) return 'em';
  return 'text';
}

/** Inline tokens → view runs. A format change becomes the old run (`del`) followed by the new run (`add`). */
export function tokensToRuns(tokens: readonly InlineToken[]): DiffRun[] {
  const out: DiffRun[] = [];
  const push = (r: DiffRun) => {
    const last = out[out.length - 1];
    if (
      last &&
      last.op === r.op &&
      last.kind === r.kind &&
      last.href === r.href &&
      last.format === r.format &&
      r.kind !== 'code' &&
      r.kind !== 'math' &&
      r.kind !== 'image' &&
      (last.marks ?? []).join() === (r.marks ?? []).join()
    )
      out[out.length - 1] = { ...last, text: last.text + r.text };
    else out.push(r);
  };
  for (const t of tokens) {
    const base = (op: DiffRun['op'], marks: InlineToken['marks'], href: string | undefined, format?: boolean): DiffRun => ({
      op,
      kind: runKind({ ...(t.atom ? { atom: t.atom } : {}), marks }),
      text: t.text,
      ...(href !== undefined ? { href } : {}),
      ...(marks.length ? { marks } : {}),
      ...(format ? { format: true } : {}),
    });
    if (t.op === 'format') {
      push(base('del', t.oldMarks ?? [], t.oldHref, true));
      push(base('add', t.marks, t.href, true));
    } else push(base(runOp(t.op), t.marks, t.href));
  }
  return out;
}

function inlineRuns(d: DiffNode['detail']): DiffRun[] {
  return d?.type === 'inline' ? tokensToRuns((d as InlineDetail).tokens) : [];
}

const lineOp = (op: 'equal' | 'insert' | 'delete'): '' | 'add' | 'del' => (op === 'insert' ? 'add' : op === 'delete' ? 'del' : '');

function codeBlockLines(d: DiffNode['detail']): Extract<RenderedDiffBlock, { type: 'code' }>['lines'] {
  if (d?.type !== 'lines') return [];
  return (d as LineDetail).lines.map((l) => {
    const runs: SourceWord[] | undefined = l.words?.map((w) => ({ op: runOp(w.op), text: w.text }));
    return runs ? { op: lineOp(l.op), text: l.text, runs } : { op: lineOp(l.op), text: l.text };
  });
}

function tableBlock(d: TableDetail) {
  const head = d.head
    ? d.head.map((h) => tokensToRuns(h.tokens))
    : d.columns.map((c): DiffRun[] => [{ op: c.op === 'insert' ? 'add' : c.op === 'delete' ? 'del' : '', kind: 'text', text: c.header }]);
  return {
    head,
    align: d.columns.map((c) => c.align),
    rows: d.rows.map((r) => ({
      change: r.op === 'insert' ? ('add' as const) : r.op === 'delete' ? ('del' as const) : ('same' as const),
      cells: r.cells.map((c) => tokensToRuns(c.tokens)),
    })),
  };
}

function commonOf(n: DiffNode, ctx: Ctx, type: string, change: BlockChange, isListItem: boolean) {
  const label = srLabel(type, change, n.move);
  return {
    ...(!isListItem && ctx.nest > 0 ? { nest: ctx.nest } : {}),
    ...(ctx.quote > 0 ? { quote: ctx.quote } : {}),
    ...(n.move ? { moved: n.move } : {}),
    ...(n.movedPeer ? { movedPeer: n.movedPeer } : {}),
    ...(label ? { srLabel: label } : {}),
    sourceLines: { ...(n.old ? { old: n.old.lines } : {}), ...(n.new && n.move !== 'from' ? { new: n.new.lines } : {}) },
  };
}

/** The block of a leaf node. */
export function leafBlock(n: DiffNode, ctx: Ctx): RenderedDiffBlock {
  const change = changeOf(n);
  const attrs = n.attrs?.new ?? n.attrs?.old ?? {};
  const d = n.detail;
  const id = n.id;
  switch (n.blockKind) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, attrs.depth ?? 1)) as 1 | 2 | 3 | 4 | 5 | 6;
      return { id, type: 'heading', level, change, runs: inlineRuns(d), ...commonOf(n, ctx, 'heading', change, false) };
    }
    case 'paragraph':
      return { id, type: 'paragraph', change, runs: inlineRuns(d), ...commonOf(n, ctx, 'paragraph', change, false) };
    case 'image': {
      const v = d as VisualDetail | undefined;
      return {
        id,
        type: 'image',
        change,
        alt: v?.alt ?? '',
        ...(v?.oldSrc !== undefined ? { oldSrc: v.oldSrc } : {}),
        ...(v?.newSrc !== undefined ? { newSrc: v.newSrc } : {}),
        ...commonOf(n, ctx, 'image', change, false),
      };
    }
    case 'code':
      return { id, type: 'code', change, lang: attrs.lang ?? null, lines: codeBlockLines(d), ...commonOf(n, ctx, 'code', change, false) };
    case 'mermaid': {
      const v = d as VisualDetail | undefined;
      return {
        id,
        type: 'mermaid',
        change,
        ...(v?.oldSource !== undefined ? { oldSource: v.oldSource } : {}),
        ...(v?.newSource !== undefined ? { newSource: v.newSource } : {}),
        ...commonOf(n, ctx, 'mermaid', change, false),
      };
    }
    case 'math': {
      const v = d as VisualDetail | undefined;
      return {
        id,
        type: 'math',
        change,
        ...(v?.oldSource !== undefined ? { oldTex: v.oldSource } : {}),
        ...(v?.newSource !== undefined ? { newTex: v.newSource } : {}),
        ...commonOf(n, ctx, 'math', change, false),
      };
    }
    case 'table': {
      const t = d?.type === 'table' ? tableBlock(d as TableDetail) : { head: [], align: [], rows: [] };
      return { id, type: 'table', change, ...t, ...commonOf(n, ctx, 'table', change, false) };
    }
    case 'thematicBreak':
      return { id, type: 'thematicBreak', change, ...commonOf(n, ctx, 'thematicBreak', change, false) };
    default: {
      const v = d as VisualDetail | undefined;
      return {
        id,
        type: 'raw',
        change,
        ...(v?.oldSource !== undefined ? { oldSource: v.oldSource } : {}),
        ...(v?.newSource !== undefined ? { newSource: v.newSource } : {}),
        ...commonOf(n, ctx, 'raw', change, false),
      };
    }
  }
}

const attrsChanged = (n: DiffNode) => JSON.stringify(n.attrs?.old ?? {}) !== JSON.stringify(n.attrs?.new ?? {});

/** Lead paragraph of a list item / alert / footnote: runs, change, and the children that follow it. */
function lead(n: DiffNode): { runs: DiffRun[]; change: BlockChange; rest: readonly DiffNode[] } {
  const kids = n.children ?? [];
  const first = kids[0];
  const own = changeOf(n);
  if (first && first.blockKind === 'paragraph') {
    const second = kids[1];
    if (n.kind === 'modified' && first.kind === 'deleted' && second?.kind === 'inserted' && second.blockKind === 'paragraph')
      return { runs: [...inlineRuns(first.detail), ...inlineRuns(second.detail)], change: 'mod', rest: kids.slice(2) };
    if (n.kind !== 'modified') return { runs: inlineRuns(first.detail), change: own, rest: kids.slice(1) };
    if (first.kind === 'equal') return { runs: inlineRuns(first.detail), change: attrsChanged(n) ? 'mod' : 'same', rest: kids.slice(1) };
    if (first.kind === 'modified') return { runs: inlineRuns(first.detail), change: 'mod', rest: kids.slice(1) };
  }
  return { runs: [], change: n.kind === 'modified' ? (attrsChanged(n) ? 'mod' : 'same') : own, rest: kids };
}

function marker(item: DiffNode, ctx: Ctx): string {
  const useNew = item.new !== undefined && item.move !== 'from';
  const list = useNew ? ctx.list?.new : ctx.list?.old;
  if (!list?.ordered) return '-';
  const ref = useNew ? item.new : item.old;
  const index = Number(ref?.blockId.split('.').pop() ?? 0);
  return `${(list.start ?? 1) + index}.`;
}

/** The lead block of a container (list item, alert, footnote definition), or `null` for lists and blockquotes. */
export function leadBlock(n: DiffNode, ctx: Ctx): { block: RenderedDiffBlock; rest: readonly DiffNode[]; ctx: Ctx } | null {
  if (n.blockKind === 'listItem') {
    const l = lead(n);
    const checked = (n.attrs?.new ?? n.attrs?.old)?.checked;
    return {
      block: {
        id: n.id,
        type: 'listItem',
        change: l.change,
        marker: marker(n, ctx),
        depth: Math.max(0, ctx.depth),
        ...(typeof checked === 'boolean' ? { checked } : {}),
        runs: l.runs,
        ...commonOf(n, ctx, 'listItem', l.change, true),
      },
      rest: l.rest,
      ctx: { ...ctx, nest: ctx.nest + 1 },
    };
  }
  if (n.blockKind === 'alert') {
    const l = lead(n);
    const alertType = (n.attrs?.new ?? n.attrs?.old)?.alertType ?? 'NOTE';
    return {
      block: { id: n.id, type: 'alert', change: l.change, alertType, runs: l.runs, ...commonOf(n, ctx, 'alert', l.change, false) },
      rest: l.rest,
      ctx: { ...ctx, quote: ctx.quote + 1 },
    };
  }
  if (n.blockKind === 'footnoteDefinition') {
    const l = lead(n);
    const label = (n.attrs?.new ?? n.attrs?.old)?.label ?? '';
    const runs: DiffRun[] = [{ op: '', kind: 'text', text: `[^${label}] ` }, ...l.runs];
    return {
      block: { id: n.id, type: 'paragraph', change: l.change, runs, ...commonOf(n, ctx, 'paragraph', l.change, false) },
      rest: l.rest,
      ctx: { ...ctx, nest: ctx.nest + 1 },
    };
  }
  return null;
}

/** Context for the children of a container without a lead block. */
export function childCtx(n: DiffNode, ctx: Ctx): Ctx {
  if (n.blockKind === 'list')
    return { ...ctx, depth: ctx.depth + 1, list: { ...(n.attrs?.old ? { old: n.attrs.old } : {}), ...(n.attrs?.new ? { new: n.attrs.new } : {}) } };
  if (n.blockKind === 'blockquote') return { ...ctx, quote: ctx.quote + 1 };
  return ctx;
}

/** Every block of a node, unfolded. */
export function blocksOf(n: DiffNode, ctx: Ctx, out: RenderedDiffBlock[]): void {
  if (!n.children) {
    out.push(leafBlock(n, ctx));
    return;
  }
  const l = leadBlock(n, ctx);
  if (l) {
    out.push(l.block);
    for (const c of l.rest) blocksOf(c, l.ctx, out);
    return;
  }
  const cc = childCtx(n, ctx);
  for (const c of n.children) blocksOf(c, cc, out);
}

export function foldBlock(hidden: readonly RenderedDiffBlock[]): RenderedDiffBlock {
  const types = new Set(hidden.map((b) => b.type));
  const n = hidden.length;
  const what = types.size === 1 ? noun(hidden[0]!.type, n !== 1) : n === 1 ? 'block' : 'blocks';
  return { id: `fold-${hidden[0]!.id}`, type: 'fold', change: 'same', hiddenBlocks: n, label: `${n} unchanged ${what}`, blocks: hidden };
}

/** Folded emission (toRenderedDiffBlocks with collapseUnchanged). */
export function emitFolded(nodes: readonly DiffNode[], ctx: Ctx, out: RenderedDiffBlock[], context: number): void {
  let hidden: RenderedDiffBlock[] = [];
  const flush = () => {
    if (hidden.length) out.push(foldBlock(hidden));
    hidden = [];
  };
  const changed = nodes.map((n) => n.kind !== 'equal');
  const near = (i: number, dir: -1 | 1) => {
    for (let k = 1; k <= context; k++) if (changed[i + dir * k]) return true;
    return false;
  };
  nodes.forEach((n, i) => {
    if (changed[i]) {
      flush();
      emitChanged(n, ctx, out, context);
      return;
    }
    const before = near(i, -1);
    const after = near(i, 1);
    if (before || after) {
      flush();
      emitContext(n, ctx, out, before && after ? 'both' : before ? 'start' : 'end');
      return;
    }
    blocksOf(n, ctx, hidden);
  });
  flush();
}

function emitChanged(n: DiffNode, ctx: Ctx, out: RenderedDiffBlock[], context: number): void {
  if (n.kind !== 'modified' || !n.children) {
    blocksOf(n, ctx, out);
    return;
  }
  const l = leadBlock(n, ctx);
  if (l) {
    out.push(l.block);
    emitFolded(l.rest, l.ctx, out, context);
    return;
  }
  emitFolded(n.children, childCtx(n, ctx), out, context);
}

/** An unchanged node shown as context; `edge` says on which side the change is (`start`: the change precedes it). */
function emitContext(n: DiffNode, ctx: Ctx, out: RenderedDiffBlock[], edge: 'start' | 'end' | 'both'): void {
  if (!n.children) {
    out.push(leafBlock(n, ctx));
    return;
  }
  const l = leadBlock(n, ctx);
  if (l) {
    out.push(l.block);
    const hidden: RenderedDiffBlock[] = [];
    for (const c of l.rest) blocksOf(c, l.ctx, hidden);
    if (hidden.length) out.push(foldBlock(hidden));
    return;
  }
  const kids = n.children;
  const cc = childCtx(n, ctx);
  if (kids.length <= 2 && edge === 'both') {
    for (const c of kids) emitContext(c, cc, out, 'both');
    return;
  }
  const showFirst = edge === 'start' || edge === 'both';
  const showLast = edge === 'end' || edge === 'both';
  const hidden: RenderedDiffBlock[] = [];
  kids.forEach((c, i) => {
    if ((showFirst && i === 0) || (showLast && i === kids.length - 1)) {
      if (hidden.length) out.push(foldBlock(hidden.splice(0)));
      emitContext(c, cc, out, i === 0 ? 'start' : 'end');
    } else blocksOf(c, cc, hidden);
  });
  if (hidden.length) out.push(foldBlock(hidden));
}
