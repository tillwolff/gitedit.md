/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { raw } from 'hast-util-raw';
import type { Element, ElementContent, Root, RootContent } from 'hast';
import { createPageRenderer, defaultClassifyLink, gitEditAssetUrl, type PageRenderer, type RenderHooks } from '../src/index';

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

export const testHooks: RenderHooks = {
  classifyLink: defaultClassifyLink,
  assetUrl: (path, rev) => gitEditAssetUrl('acme-platform', rev, path),
};

export function renderer(extra: Partial<Parameters<typeof createPageRenderer>[0]> = {}): PageRenderer {
  return createPageRenderer({ hooks: testHooks, ...extra });
}

export async function renderHtml(text: string, path = 'docs/guides/page.md', r: PageRenderer = renderer()): Promise<string> {
  const res = await r.render({ path, text, rev: null, theme: 'light' });
  return res.blocks.map((b) => b.html).join('\n');
}

/** Parses an HTML string into hast (parse5 via hast-util-raw). */
export function parseHtml(html: string): Root {
  return raw({ type: 'root', children: [{ type: 'raw', value: html }] } as Root) as Root;
}

export function walkElements(node: Root | Element, fn: (el: Element) => void): void {
  for (const c of node.children) {
    if (c.type === 'element') {
      fn(c);
      walkElements(c, fn);
    }
  }
}

export function allElements(html: string): Element[] {
  const out: Element[] = [];
  walkElements(parseHtml(html), (e) => out.push(e));
  return out;
}

export function textOf(node: Root | ElementContent | RootContent): string {
  if (node.type === 'text') return node.value;
  if ('children' in node) return (node.children as ElementContent[]).map(textOf).join('');
  return '';
}

function classes(el: Element): string[] {
  const c: unknown = el.properties['className'];
  return Array.isArray(c) ? c.map(String) : typeof c === 'string' ? c.split(/\s+/) : [];
}

const KEEP_ATTRS = ['href', 'src', 'align', 'checked', 'type', 'open', 'width', 'height', 'alt', 'title', 'media', 'srcSet', 'start', 'disabled'];
const KEEP_CLASSES = new Set(['task-list-item', 'contains-task-list', 'footnotes']);

function normHref(v: string): string {
  // GitHub suffixes footnote ids with a per-render run id and prefixes them inconsistently between modes.
  return v.replace(/-[0-9a-f]{32}$/, '').replace(/^#user-content-/, '#');
}

function normSrc(v: string): string {
  const last = v.split('/').pop() ?? v;
  return last;
}

/** A compact structural form of one node (tags, kept attributes, normalized text). */
export function canonical(node: ElementContent | RootContent): string {
  if (node.type === 'text') return node.value.replace(/\s+/g, ' ');
  if (node.type !== 'element') return '';
  const el = node;
  const cls = classes(el);
  const tag = el.tagName;
  // Wrappers GitHub adds around content.
  if (tag === 'markdown-accessiblity-table' || tag === 'themed-picture') return kids(el);
  if (tag === 'a' && el.properties['target'] === '_blank' && el.children.some((c) => c.type === 'element' && c.tagName === 'img')) return kids(el);
  // Our chrome around content.
  if (tag === 'a' && cls.includes('ge-anchor')) return '';
  if (tag === 'svg') return '';
  if (cls.includes('ge-code__header')) return '';
  // Code blocks: GitHub `div.highlight > pre` / `pre[lang]`, ours `div.ge-code > pre.shiki`: compare the text.
  if ((tag === 'div' && (cls.includes('highlight') || cls.includes('ge-code'))) || (tag === 'pre' && !cls.includes('ge-mermaid__source'))) {
    const pre = tag === 'pre' ? el : findFirst(el, 'pre');
    return `pre(${JSON.stringify(textOf(pre ?? el).replace(/\n$/, ''))})`;
  }
  // Math: GitHub `<math-renderer>$x$</math-renderer>` (client-side), ours KaTeX with the TeX in an annotation.
  if (tag === 'math-renderer')
    return `math(${JSON.stringify(
      textOf(el)
        .replace(/^\$+|\$+$/g, '')
        .trim(),
    )})`;
  if (cls.includes('ge-math')) {
    const ann = findFirst(el, 'annotation');
    return `math(${JSON.stringify((ann ? textOf(ann) : textOf(el)).trim())})`;
  }
  // Mermaid: GitHub's enrichment section, our figure.
  if (tag === 'section' && el.properties['dataType'] === 'mermaid') return `mermaid(${JSON.stringify(textOf(findFirst(el, 'pre') ?? el).trim())})`;
  if (tag === 'figure' && cls.includes('ge-mermaid')) return `mermaid(${JSON.stringify(textOf(findFirst(el, 'code') ?? el).trim())})`;
  // Alerts: GitHub `div.markdown-alert-note`, ours the same classes.
  const alert = cls.find((c) => /^markdown-alert-(note|tip|important|warning|caution)$/.test(c));
  if (alert)
    return `alert:${alert.slice('markdown-alert-'.length)}(${kids(el, (c) => !(c.type === 'element' && classes(c).includes('markdown-alert-title')))})`;
  if (tag === 'h2' && cls.includes('sr-only')) return '';
  const attrs: string[] = [];
  for (const k of KEEP_ATTRS) {
    const v = el.properties[k];
    if (v === undefined || v === null || v === false) continue;
    let s = Array.isArray(v) ? v.join(' ') : String(v);
    if (k === 'href') s = normHref(s);
    if (k === 'src' || k === 'srcSet') s = normSrc(s);
    if (k === 'type' && tag !== 'input') continue;
    attrs.push(`${k}=${JSON.stringify(s)}`);
  }
  const keptClasses = cls.filter((c) => KEEP_CLASSES.has(c));
  if (keptClasses.length) attrs.push(`class=${JSON.stringify(keptClasses.sort().join(' '))}`);
  return `${tag}${attrs.length ? `[${attrs.join(',')}]` : ''}(${kids(el)})`;
}

function findFirst(el: Element, tag: string): Element | null {
  for (const c of el.children) {
    if (c.type !== 'element') continue;
    if (c.tagName === tag) return c;
    const hit = findFirst(c, tag);
    if (hit) return hit;
  }
  return null;
}

function kids(el: Element, keep: (c: ElementContent) => boolean = () => true): string {
  return el.children.filter(keep).map(canonical).join('').replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
}

/** Top-level blocks of an HTML document in canonical form (whitespace-only text dropped). */
export function canonicalBlocks(html: string): string[] {
  return parseHtml(html)
    .children.map((c) => canonical(c as ElementContent).trim())
    .filter((s) => s !== '');
}

/** Longest common subsequence of two block lists: the matched pairs. */
export function matchBlocks(a: readonly string[], b: readonly string[]): { matched: number; onlyA: string[]; onlyB: string[] } {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const onlyA: string[] = [];
  const onlyB: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) onlyA.push(a[i++]!);
    else onlyB.push(b[j++]!);
  }
  while (i < n) onlyA.push(a[i++]!);
  while (j < m) onlyB.push(b[j++]!);
  return { matched: dp[0]![0]!, onlyA, onlyB };
}
