import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeLineBreaks } from '@gitedit/text';
import type { DiffNode, RenderedDiffBlock } from '../src/index';

/** Board texts from tools/fixture-repo (canonical LF even if a checkout converted line endings). */
export const fixture = (name: string): string => normalizeLineBreaks(readFileSync(join(__dirname, 'fixtures', name), 'utf8'));

/** `[-x-]` / `{+x+}` markup of runs (the inverse of `parseWordDiff`). */
export function formatWordDiff(runs: readonly { readonly op: '' | 'add' | 'del'; readonly text: string }[]): string {
  return runs.map((r) => (r.op === 'del' ? `[-${r.text}-]` : r.op === 'add' ? `{+${r.text}+}` : r.text)).join('');
}

/** Compact one-line description of a rendered block: `type change text`. */
export function describe1(b: RenderedDiffBlock): string {
  switch (b.type) {
    case 'heading':
      return `h${b.level} ${b.change} ${formatWordDiff(b.runs)}`;
    case 'paragraph':
    case 'alert':
      return `${b.type} ${b.change} ${formatWordDiff(b.runs)}`.replace(/\n/g, ' ');
    case 'listItem':
      return `li${b.depth} ${b.marker} ${b.change} ${formatWordDiff(b.runs)}`.replace(/\n/g, ' ');
    case 'fold':
      return `fold ${b.label}`;
    case 'table':
      return `table ${b.change} ${b.rows.map((r) => `${r.change}:${r.cells.map(formatWordDiff).join('|')}`).join(' / ')}`;
    case 'code':
      return `code ${b.change} ${b.lines.map((l) => `${l.op || '='}${l.runs ? formatWordDiff(l.runs) : l.text}`).join(' / ')}`;
    case 'math':
      return `math ${b.change}`;
    case 'mermaid':
      return `mermaid ${b.change}`;
    case 'image':
      return `image ${b.change} ${b.oldSrc ?? ''}→${b.newSrc ?? ''}`;
    default:
      return `${b.type} ${b.change}`;
  }
}

/** Flat list of `kind blockKind` of a node tree (depth-first), for alignment assertions. */
export function kinds(nodes: readonly DiffNode[], depth = 0): string[] {
  return nodes.flatMap((n) => [`${'  '.repeat(depth)}${n.kind} ${n.blockKind}`, ...(n.children ? kinds(n.children, depth + 1) : [])]);
}
