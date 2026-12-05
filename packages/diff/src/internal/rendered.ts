/**
 * Rendered diff engine core (IMPLEMENTATION 3.6 steps 2-4): block trees → alignment → diff nodes with details →
 * moves. DOM-free; runs in the markdown worker.
 */
import { throwIfAborted } from '@gitedit/platform';
import type { ParsedDocument } from '@gitedit/markdown';
import type { BlockAttrs, BlockRef, ChangeKind, DiffBlockKind, DiffNode, InlineDetail, LineDetail, TableDetail, VisualDetail } from '../types';
import { alignBlocks, keyOf, type Pair } from './align';
import { buildBlocks, sideContext, type BNode } from './blocks';
import { codeLines } from './code';
import { diffTokens, sideTokens, tokenize } from './inline';
import { diffTables, sideTable } from './table';

export interface EngineOptions {
  readonly ignoreWhitespace: boolean;
  readonly theta: number;
  readonly signal?: AbortSignal;
}

interface MNode {
  id: string;
  kind: ChangeKind;
  blockKind: DiffBlockKind;
  old?: BlockRef;
  new?: BlockRef;
  similarity?: number;
  movedPeer?: string;
  move?: 'from' | 'to';
  children?: MNode[];
  detail?: InlineDetail | LineDetail | TableDetail | VisualDetail;
  attrs?: { old?: BlockAttrs; new?: BlockAttrs };
}

const idOf = (prefix: 'n' | 'o', b: BNode) => `${prefix}${b.ref.blockId.slice(1).replace(/\./g, '-')}`;

export function diffBlocks(oldDoc: ParsedDocument | null, newDoc: ParsedDocument | null, o: EngineOptions): DiffNode[] {
  const A = oldDoc ? buildBlocks(oldDoc, sideContext(oldDoc)) : [];
  throwIfAborted(o.signal);
  const B = newDoc ? buildBlocks(newDoc, sideContext(newDoc)) : [];
  throwIfAborted(o.signal);
  const keys = new Map<MNode, string>();
  const texts = new Map<MNode, string>();
  const root = fromPairs(alignBlocks(A, B, { ignoreWhitespace: o.ignoreWhitespace, theta: o.theta }), o, keys, texts);
  throwIfAborted(o.signal);
  detectMoves(root, keys, texts);
  return root;
}

function fromPairs(pairs: readonly Pair[], o: EngineOptions, keys: Map<MNode, string>, texts: Map<MNode, string>): MNode[] {
  return pairs.map((p) => {
    switch (p.op) {
      case 'equal':
        return equalNode(p.a, p.b);
      case 'modified':
        return modifiedNode(p.a, p.b, p.sim, o, keys, texts);
      case 'deleted':
        return sideNode(p.a, 'deleted', o, keys, texts);
      case 'inserted':
        return sideNode(p.b, 'inserted', o, keys, texts);
    }
  });
}

function equalNode(a: BNode, b: BNode): MNode {
  const n: MNode = { id: idOf('n', b), kind: 'equal', blockKind: b.kind, old: a.ref, new: b.ref, attrs: { old: a.attrs, new: b.attrs } };
  if (b.container) n.children = b.children.map((c, i) => equalNode(a.children[i] ?? c, c));
  else n.detail = leafDetail(a, b, 'equal', { ignoreWhitespace: false, theta: 0.5 });
  return n;
}

function modifiedNode(a: BNode, b: BNode, sim: number, o: EngineOptions, keys: Map<MNode, string>, texts: Map<MNode, string>): MNode {
  const n: MNode = { id: idOf('n', b), kind: 'modified', blockKind: b.kind, old: a.ref, new: b.ref, similarity: sim, attrs: { old: a.attrs, new: b.attrs } };
  if (a.container && b.container)
    n.children = fromPairs(alignBlocks(a.children, b.children, { ignoreWhitespace: o.ignoreWhitespace, theta: o.theta }), o, keys, texts);
  else n.detail = leafDetail(a, b, 'diff', o);
  return n;
}

function sideNode(b: BNode, kind: 'inserted' | 'deleted', o: EngineOptions, keys: Map<MNode, string>, texts: Map<MNode, string>): MNode {
  const n: MNode =
    kind === 'inserted'
      ? { id: idOf('n', b), kind, blockKind: b.kind, new: b.ref, attrs: { new: b.attrs } }
      : { id: idOf('o', b), kind, blockKind: b.kind, old: b.ref, attrs: { old: b.attrs } };
  keys.set(n, keyOf(b, o.ignoreWhitespace));
  texts.set(n, b.text);
  if (b.container) n.children = b.children.map((c) => sideNode(c, kind, o, new Map(), new Map()));
  else n.detail = kind === 'inserted' ? leafDetail(null, b, 'insert', o) : leafDetail(b, null, 'delete', o);
  return n;
}

type Mode = 'equal' | 'diff' | 'insert' | 'delete';

function inlineOf(b: BNode, segment: boolean) {
  return tokenize(b.node.children ?? [], { segment, stripAlertMarker: b.alertLead, defs: b.side.defs });
}

function leafDetail(a: BNode | null, b: BNode | null, mode: Mode, o: { readonly ignoreWhitespace: boolean; readonly theta: number }): MNode['detail'] {
  const one = (b ?? a)!;
  const value = (x: BNode | null) => (x ? (x.node.value ?? '') : null);
  switch (one.kind) {
    case 'heading':
    case 'paragraph': {
      if (mode === 'diff') return { type: 'inline', tokens: diffTokens(inlineOf(a!, true), inlineOf(b!, true)) };
      return { type: 'inline', tokens: sideTokens(inlineOf(one, false), mode === 'equal' ? 'equal' : mode) };
    }
    case 'image':
      return {
        type: 'visual',
        kind: 'image',
        ...(a ? { oldSrc: a.attrs.src ?? '' } : {}),
        ...(b ? { newSrc: b.attrs.src ?? '' } : {}),
        alt: one.attrs.alt ?? '',
      };
    case 'code':
      if (mode === 'equal') return codeLines(value(b), value(b), o);
      return codeLines(mode === 'insert' ? null : value(a), mode === 'delete' ? null : value(b), o);
    case 'mermaid':
    case 'math': {
      const d: VisualDetail = {
        type: 'visual',
        kind: one.kind,
        ...(a && mode !== 'equal' ? { oldSource: value(a)! } : mode === 'equal' ? { oldSource: value(b)! } : {}),
        ...(b ? { newSource: value(b)! } : {}),
        ...(mode === 'diff' ? { source: codeLines(value(a), value(b), o) } : {}),
      };
      return d;
    }
    case 'table':
      if (mode === 'diff') return diffTables(a!, b!, o);
      return sideTable(one, mode === 'equal' ? 'equal' : mode);
    case 'thematicBreak':
      return undefined;
    default: {
      const kind = one.kind === 'html' ? 'html' : 'raw';
      return {
        type: 'visual',
        kind,
        ...(a && mode !== 'equal' ? { oldSource: a.src } : mode === 'equal' ? { oldSource: b!.src } : {}),
        ...(b ? { newSource: b.src } : {}),
        ...(mode === 'diff' ? { source: codeLines(a!.src, b!.src, o) } : {}),
      };
    }
  }
}

/** Step 3.5: a deleted and an inserted block with equal keys (unique on both sides) become a move. */
function detectMoves(root: MNode[], keys: Map<MNode, string>, texts: Map<MNode, string>): void {
  const dels = new Map<string, MNode[]>();
  const ins = new Map<string, MNode[]>();
  const walk = (nodes: readonly MNode[]) => {
    for (const n of nodes) {
      if (n.kind === 'deleted' || n.kind === 'inserted') {
        const k = keys.get(n);
        if (k === undefined || n.blockKind === 'thematicBreak' || (texts.get(n) ?? '').trim().length < 2) continue;
        const m = n.kind === 'deleted' ? dels : ins;
        m.set(k, [...(m.get(k) ?? []), n]);
      } else if (n.children) walk(n.children);
    }
  };
  walk(root);
  for (const [k, ds] of dels) {
    const is = ins.get(k);
    if (ds.length !== 1 || !is || is.length !== 1) continue;
    const from = ds[0]!;
    const to = is[0]!;
    markMoved(from, 'from');
    markMoved(to, 'to');
    from.movedPeer = to.id;
    to.movedPeer = from.id;
    if (from.old) to.old = from.old;
  }
}

function markMoved(n: MNode, role: 'from' | 'to'): void {
  n.kind = 'moved';
  n.move = role;
  n.children?.forEach((c) => markMoved(c, role));
}
