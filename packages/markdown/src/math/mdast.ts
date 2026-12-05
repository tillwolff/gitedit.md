import type { Nodes, Paragraph, Parent, Root } from 'mdast';
import type { CompileContext, Extension as FromMarkdownExtension } from 'mdast-util-from-markdown';
import { mathToMarkdown, type InlineMath, type Math } from 'mdast-util-math';
import type { Handle as ToMarkdownHandle, Options as ToMarkdownExtension } from 'mdast-util-to-markdown';
import type { Point, Token } from 'micromark-util-types';

/**
 * mdast side of `micromark-extension-github-math`: `mathText` tokens become mdast-util-math compatible
 * `inlineMath` nodes (same `data.hName`/`hProperties`/`hChildren`, so `mdast-util-to-hast` and KaTeX transforms
 * work unchanged), and a paragraph that consists of exactly one `$$…$$` becomes a `math` node (display math,
 * GitHub's paragraph rule). The delimiter form is recorded in `data.math` so printers keep what the author wrote.
 */

/** How a math node was written (FR-MD-05). `fence` is a ```` ```math ```` `code` node (see `mathOf`). */
export type MathForm = 'dollar' | 'double-dollar' | 'dollar-backtick' | 'display' | 'fence';

export interface MathSyntaxData {
  readonly form: MathForm;
  /** Opening delimiter exactly as written: `$`, `$$`, `` $` ``, ```` $`` ````. */
  readonly open: string;
  /** Closing delimiter exactly as written. */
  readonly close: string;
  /** Source range of the content between the delimiters, relative to `node.position.start.offset`. */
  readonly inner: readonly [number, number];
}

declare module 'mdast-util-math' {
  interface InlineMathData {
    math?: MathSyntaxData;
  }
  interface MathData {
    math?: MathSyntaxData;
  }
}

declare module 'mdast-util-from-markdown' {
  interface CompileData {
    githubMathOpen?: { readonly text: string; readonly end: Point } | undefined;
    githubMathClose?: { readonly text: string; readonly start: Point } | undefined;
  }
}

function inlineMathData(value: string, math: MathSyntaxData): InlineMath['data'] {
  return {
    hName: 'code',
    hProperties: { className: ['language-math', 'math-inline'] },
    hChildren: [{ type: 'text', value }],
    math,
  } as InlineMath['data'];
}

function displayMathData(value: string, math: MathSyntaxData): Math['data'] {
  return {
    hName: 'pre',
    hChildren: [{ type: 'element', tagName: 'code', properties: { className: ['language-math', 'math-display'] }, children: [{ type: 'text', value }] }],
    math,
  } as Math['data'];
}

/** CommonMark code-span content normalization (line endings → spaces, one padding space stripped). */
function normalizeCodeContent(raw: string): string {
  const value = raw.replace(/\r\n|\r|\n/g, ' ');
  if (value.length >= 2 && value.startsWith(' ') && value.endsWith(' ') && /[^ ]/.test(value)) return value.slice(1, -1);
  return value;
}

function enterMathText(this: CompileContext, token: Token): undefined {
  this.data.githubMathOpen = undefined;
  this.data.githubMathClose = undefined;
  const node: InlineMath = { type: 'inlineMath', value: '', data: inlineMathData('', { form: 'dollar', open: '$', close: '$', inner: [1, 1] }) };
  this.enter(node, token);
}

function exitMathTextSequence(this: CompileContext, token: Token): undefined {
  const text = this.sliceSerialize(token);
  if (this.data.githubMathOpen === undefined) this.data.githubMathOpen = { text, end: token.end };
  else this.data.githubMathClose = { text, start: token.start };
}

function exitMathText(this: CompileContext, token: Token): undefined {
  const node = this.stack[this.stack.length - 1] as InlineMath;
  const open = this.data.githubMathOpen;
  const close = this.data.githubMathClose;
  this.exit(token);
  this.data.githubMathOpen = undefined;
  this.data.githubMathClose = undefined;
  if (!open || !close) return;
  let value = this.sliceSerialize({ start: open.end, end: close.start });
  const form: MathForm = open.text.startsWith('$`') ? 'dollar-backtick' : open.text === '$$' ? 'double-dollar' : 'dollar';
  if (form === 'dollar-backtick') value = normalizeCodeContent(value);
  // GFM tables: `\|` inside a cell is a pipe (like mdast-util-gfm-table does for code spans).
  if ((this.data as { inTable?: boolean }).inTable) value = value.replace(/\\\|/g, '|');
  const base = token.start.offset;
  node.value = value;
  node.data = inlineMathData(value, { form, open: open.text, close: close.text, inner: [open.end.offset - base, close.start.offset - base] });
}

/** Paragraphs that consist of exactly one `$$…$$` become display `math` nodes (GitHub's paragraph rule). */
export function transformDisplayMath(tree: Root): undefined {
  visitParents(tree);
  return undefined;
}

function visitParents(parent: Parent): void {
  const children = parent.children as Nodes[];
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.type === 'paragraph') {
      const math = displayFromParagraph(child);
      if (math) children[i] = math;
      continue;
    }
    if ('children' in child && child.type !== 'heading' && child.type !== 'table') visitParents(child as Parent);
  }
}

function displayFromParagraph(paragraph: Paragraph): Math | null {
  if (paragraph.children.length !== 1) return null;
  const only = paragraph.children[0]!;
  if (only.type !== 'inlineMath') return null;
  const syntax = only.data?.math;
  if (!syntax || syntax.form !== 'double-dollar') return null;
  const p = paragraph.position;
  const c = only.position;
  if (!p || !c || p.start.offset !== c.start.offset) return null;
  const value = only.value.replace(/^[ \t]*\n/, '').replace(/\n[ \t]*$/, '');
  return {
    type: 'math',
    meta: null,
    value,
    position: { start: { ...p.start }, end: { ...c.end } },
    data: displayMathData(value, { ...syntax, form: 'display' }),
  };
}

/** mdast-util-from-markdown extension for {@link githubMath} tokens. */
export function githubMathFromMarkdown(): FromMarkdownExtension {
  return {
    enter: { mathText: enterMathText },
    exit: { mathText: exitMathText, mathTextSequence: exitMathTextSequence },
    transforms: [transformDisplayMath],
  };
}

function longestRun(value: string, char: string): number {
  let longest = 0;
  let run = 0;
  for (const c of value) {
    if (c === char) {
      run++;
      if (run > longest) longest = run;
    } else run = 0;
  }
  return longest;
}

const ALNUM_RE = /[\p{L}\p{N}]/u;

/** `$value$` is read back as the same math under the GitHub rules in this position. */
function dollarIsSafe(value: string, before: string, after: string): boolean {
  if (value === '' || /[\r\n]/.test(value)) return false;
  if (/^[\s`$]/.test(value) || /[\s\\]$/.test(value)) return false;
  // Any unescaped `$` inside could close early.
  if (/(^|[^\\])(\\\\)*\$/.test(value)) return false;
  if (before !== '' && ALNUM_RE.test(before)) return false;
  if (after !== '' && (ALNUM_RE.test(after) || after === '$')) return false;
  return true;
}

function codeVariant(value: string, minTicks = 1): string {
  const ticks = '`'.repeat(Math.max(minTicks, longestRun(value, '`') + 1));
  const pad = /^[ `]|[ `]$/.test(value) && /[^ ]/.test(value) ? ' ' : '';
  return `$${ticks}${pad}${value.replace(/\r\n|\r|\n/g, ' ')}${pad}${ticks}$`;
}

/**
 * mdast-util-to-markdown extension that keeps the recorded delimiter form (`$…$`, `$$…$$`, `` $`…`$ ``, display
 * paragraphs) and falls back to the always-safe `` $`…`$ `` form when `$…$` would not read back under GitHub's
 * rules. New nodes (no `data.math`) print as `$…$` when safe.
 */
export function githubMathToMarkdown(): ToMarkdownExtension {
  const base = mathToMarkdown();
  const inlineMath = (
    node: InlineMath,
    _parent: Parameters<ToMarkdownHandle>[1],
    _state: Parameters<ToMarkdownHandle>[2],
    info: Parameters<ToMarkdownHandle>[3],
  ): string => {
    const value = node.value ?? '';
    const syntax = node.data?.math;
    if (syntax?.form === 'dollar-backtick') return codeVariant(value, syntax.open.length - 1);
    if (syntax?.form === 'double-dollar' && value !== '' && !/[\r\n]/.test(value) && !value.includes('$$') && !/^\s|\s$/.test(value)) {
      if (!(info.after !== '' && ALNUM_RE.test(info.after)) && !(info.before !== '' && ALNUM_RE.test(info.before))) return `$$${value}$$`;
    }
    if (dollarIsSafe(value, info.before, info.after)) return `$${value}$`;
    return codeVariant(value);
  };
  inlineMath.peek = () => '$';
  const baseMath = base.handlers!.math!;
  const math: ToMarkdownHandle = (node: Math, parent, state, info) => {
    const syntax = node.data?.math;
    if (syntax?.form === 'display') {
      const value = node.value ?? '';
      const singleLine = !/\n/.test(value) && node.position !== undefined && node.position.start.line === node.position.end.line;
      return singleLine ? `$$${value}$$` : `$$\n${value}\n$$`;
    }
    return baseMath(node, parent, state, info);
  };
  return { ...base, handlers: { ...base.handlers, inlineMath, math } };
}
