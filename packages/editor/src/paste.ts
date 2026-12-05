import type { Element, ElementContent, Nodes as HastNodes, Root as HastRoot, RootContent as HastRootContent } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { toMdast } from 'hast-util-to-mdast';
import type { Root } from 'mdast';

/**
 * Rich paste pipeline (FR-EDIT-11, IMPLEMENTATION 3.4 "Paste"): HTML is parsed inertly (`hast-util-from-html`, the
 * parser behind `rehype-parse`; never inserted as DOM) → cleanup rules per source app → `hast-util-to-mdast` →
 * mdast → ProseMirror slice through md-bridge's schema (`mdastToSlice`). Plain text that looks like Markdown is parsed
 * as Markdown. `Mod-Shift-V` pastes plain text. Spreadsheet paste creates a GFM table from `text/html`, with TSV as
 * fallback.
 */
export type PasteSource = 'google-docs' | 'word' | 'confluence' | 'notion' | 'spreadsheet' | 'browser' | 'plain';

export function detectPasteSource(html: string | null, plain: string | null): PasteSource {
  if (!html) return 'plain';
  if (html.includes('docs-internal-guid')) return 'google-docs';
  if (/urn:schemas-microsoft-com:office:(word|excel)|mso-|class="?Mso/i.test(html)) {
    if (/urn:schemas-microsoft-com:office:excel|ProgId content="?Excel/i.test(html)) return 'spreadsheet';
    return 'word';
  }
  if (/confluence|data-linked-resource|syntaxhighlighter/i.test(html)) return 'confluence';
  if (/notion-|class="?(to-do-list|notion)/i.test(html)) return 'notion';
  if (/google-sheets-html-origin|<table[\s>]/i.test(html) && plain !== null && plain.includes('\t')) return 'spreadsheet';
  return 'browser';
}

// ---------------------------------------------------------------------------------------------------- hast helpers

type Parent = HastRoot | Element;

function cls(node: Element): string[] {
  const c = node.properties?.['className'];
  if (Array.isArray(c)) return c.map(String);
  return typeof c === 'string' ? String(c).split(/\s+/) : [];
}

function styleOf(node: Element): string {
  const s = node.properties?.['style'];
  return typeof s === 'string' ? s : '';
}

function el(tagName: string, children: ElementContent[], properties: Element['properties'] = {}): Element {
  return { type: 'element', tagName, properties, children };
}

function textOf(n: HastNodes): string {
  if (n.type === 'text') return n.value;
  if ('children' in n) return (n.children as HastNodes[]).map(textOf).join('');
  return '';
}

const DROP = new Set([
  'script',
  'style',
  'meta',
  'link',
  'title',
  'head',
  'template',
  'noscript',
  'xml',
  'o:p',
  'object',
  'embed',
  'iframe',
  'button',
  'select',
  'textarea',
  'svg',
  'canvas',
]);
const SAFE_URL = /^(https?:|mailto:|#|\.{0,2}\/|[^:]*$)/i;

/** Rewrites children of `parent` bottom-up with `fn` (returns replacement nodes). */
function rewrite(parent: Parent, fn: (node: HastRootContent, parent: Parent) => HastRootContent[] | null): void {
  const out: HastRootContent[] = [];
  for (const child of parent.children as HastRootContent[]) {
    if (child.type === 'element') rewrite(child, fn);
    const r = fn(child, parent);
    if (r === null) out.push(child);
    else out.push(...r);
  }
  (parent as { children: HastRootContent[] }).children = out;
}

const MONO = /monospace|courier|consolas|menlo|monaco|source code|roboto mono|fira (code|mono)/i;

/** Generic cleanup: inert junk, unsafe links, presentational spans (styles → semantics where an app relies on them). */
function cleanCommon(tree: HastRoot, styleSemantics: boolean): void {
  rewrite(tree, (node) => {
    if (node.type === 'comment' || node.type === 'doctype') return [];
    if (node.type !== 'element') return null;
    const tag = node.tagName.toLowerCase();
    if (DROP.has(tag) || tag.includes(':')) return tag === 'o:p' ? [] : tag.includes(':') ? (node.children as HastRootContent[]) : [];
    if (tag === 'a') {
      const href = String(node.properties?.['href'] ?? '');
      if (!href || !SAFE_URL.test(href)) return node.children as HastRootContent[];
    }
    if (tag === 'img') {
      const src = String(node.properties?.['src'] ?? '');
      // Inline data: images arrive as files too (FR-EDIT-12); remote and relative images stay.
      if (!src || /^(data|blob|file|javascript):/i.test(src)) return [];
    }
    const style = styleOf(node);
    // Word's list markers ("1.", "·") live in mso-list:Ignore spans; the list structure is rebuilt from mso-list.
    if (/mso-list:\s*Ignore/i.test(style)) return [];
    if (tag === 'b' && /font-weight:\s*(normal|400)/i.test(style)) return node.children as HastRootContent[];
    if (styleSemantics && (tag === 'span' || tag === 'font')) {
      let kids = node.children as ElementContent[];
      if (MONO.test(style) || MONO.test(String(node.properties?.['face'] ?? ''))) kids = [el('code', kids)];
      if (/font-weight:\s*(bold|[6-9]00)/i.test(style)) kids = [el('strong', kids)];
      if (/font-style:\s*italic/i.test(style)) kids = [el('em', kids)];
      if (/text-decoration[^;]*line-through/i.test(style)) kids = [el('del', kids)];
      return kids as HastRootContent[];
    }
    return null;
  });
}

/** Google Docs: the `docs-internal-guid` wrapper, `<p>` in list items, trailing `<br>` (IMPLEMENTATION 3.4). */
function cleanGoogleDocs(tree: HastRoot): void {
  rewrite(tree, (node) => {
    if (node.type !== 'element') return null;
    const id = String(node.properties?.['id'] ?? '');
    if (id.startsWith('docs-internal-guid')) return node.children as HastRootContent[];
    if (node.tagName === 'li') {
      // <li><p>text</p></li> → <li>text</li> (keeps lists tight).
      const kids = node.children.filter((c) => !(c.type === 'text' && !c.value.trim()));
      if (kids.length === 1 && kids[0]!.type === 'element' && kids[0]!.tagName === 'p') node.children = kids[0]!.children;
    }
    return null;
  });
}

/** Word: `mso-list` paragraphs become real lists; `mso-list:Ignore` bullets and conditional comments are dropped. */
function cleanWord(tree: HastRoot): void {
  rewrite(tree, (node) => {
    if (node.type !== 'element') return null;
    if (/mso-list:\s*Ignore/i.test(styleOf(node))) return [];
    if (/mso-spacerun/i.test(styleOf(node))) return [{ type: 'text', value: ' ' }];
    return null;
  });
  const fix = (parent: Parent) => {
    const out: ElementContent[] = [];
    const kids = parent.children as ElementContent[];
    let i = 0;
    while (i < kids.length) {
      const k = kids[i]!;
      const m = k.type === 'element' ? /mso-list:\s*l(\d+)\s+level(\d+)/i.exec(styleOf(k)) : null;
      if (!m || k.type !== 'element') {
        if (k.type === 'element') fix(k);
        out.push(k);
        i++;
        continue;
      }
      // A run of list paragraphs → nested lists by level.
      type Frame = { level: number; list: Element };
      const stack: Frame[] = [];
      let root: Element | null = null;
      while (i < kids.length) {
        const p = kids[i]!;
        if (p.type === 'text' && !p.value.trim()) {
          i++;
          continue;
        }
        const mm = p.type === 'element' ? /mso-list:\s*l(\d+)\s+level(\d+)/i.exec(styleOf(p)) : null;
        if (!mm || p.type !== 'element') break;
        const level = Number(mm[2]);
        const ordered =
          /^\s*\(?[0-9a-z]{1,3}[.)]/i.test(String((p.properties?.['data-marker'] as string) ?? '')) ||
          /MsoListParagraph.*Number|ListNumber/i.test(cls(p).join(' '));
        const li = el('li', p.children);
        while (stack.length && stack[stack.length - 1]!.level > level) stack.pop();
        if (!stack.length || stack[stack.length - 1]!.level < level) {
          const list = el(ordered ? 'ol' : 'ul', []);
          if (stack.length) {
            const parentList = stack[stack.length - 1]!.list;
            const lastLi = parentList.children[parentList.children.length - 1] as Element | undefined;
            if (lastLi) lastLi.children.push(list);
            else parentList.children.push(el('li', [list]));
          } else root = list;
          stack.push({ level, list });
        }
        stack[stack.length - 1]!.list.children.push(li);
        i++;
      }
      if (root) out.push(root);
    }
    (parent as { children: ElementContent[] }).children = out;
  };
  // Word puts the list marker text ("1.", "·") in an mso-list:Ignore span; remember it before the span is dropped.
  fix(tree);
}

function markWordListMarkers(tree: HastRoot): void {
  rewrite(tree, (node) => {
    if (node.type !== 'element') return null;
    if (/mso-list:\s*l\d+\s+level\d+/i.test(styleOf(node))) {
      let marker = '';
      const find = (n: HastNodes): boolean => {
        if (n.type === 'element' && /mso-list:\s*Ignore/i.test(styleOf(n))) {
          marker = textOf(n);
          return true;
        }
        return 'children' in n && (n.children as HastNodes[]).some(find);
      };
      find(node);
      node.properties = { ...node.properties, 'data-marker': marker };
    }
    return null;
  });
}

/** Confluence: syntax-highlighter panels to fenced code, info macros to quotes, inline tasks to task items. */
function cleanConfluence(tree: HastRoot): void {
  rewrite(tree, (node) => {
    if (node.type !== 'element') return null;
    const c = cls(node);
    if (node.tagName === 'pre') {
      const params = String(node.properties?.['dataSyntaxhighlighterParams'] ?? node.properties?.['data-syntaxhighlighter-params'] ?? '');
      const m = /brush:\s*([\w+#-]+)/.exec(params);
      if (m) return [el('pre', [el('code', [{ type: 'text', value: textOf(node) }], { className: [`language-${m[1]!.toLowerCase()}`] })])];
    }
    if (c.some((x) => x.startsWith('confluence-information-macro'))) {
      const body = node.children.filter((k) => k.type === 'element' && cls(k).includes('confluence-information-macro-body'));
      return [el('blockquote', (body.length ? (body[0] as Element).children : node.children) as ElementContent[])];
    }
    if (c.includes('confluence-embedded-file-wrapper') || c.includes('code') || c.includes('panel')) {
      if (node.tagName === 'span' || node.tagName === 'div') return node.children as HastRootContent[];
    }
    if (node.tagName === 'li' && node.properties?.['dataInlineTaskId'] !== undefined) {
      const checked = c.includes('checked');
      return [el('li', [el('input', [], { type: 'checkbox', checked }), ...node.children])];
    }
    return null;
  });
}

/** Notion: to-do lists to task items; block wrappers unwrapped. */
function cleanNotion(tree: HastRoot): void {
  rewrite(tree, (node) => {
    if (node.type !== 'element') return null;
    const c = cls(node);
    if (node.tagName === 'li' && node.children.some((k) => k.type === 'element' && cls(k).some((x) => x === 'checkbox' || x.startsWith('checkbox-')))) {
      const checked = node.children.some((k) => k.type === 'element' && cls(k).includes('checkbox-on'));
      const rest = node.children.filter((k) => !(k.type === 'element' && cls(k).some((x) => x === 'checkbox' || x.startsWith('checkbox-'))));
      return [el('li', [el('input', [], { type: 'checkbox', checked }), ...rest])];
    }
    if (node.tagName === 'div' && c.some((x) => x.startsWith('notion-'))) return node.children as HastRootContent[];
    return null;
  });
}

/** Converts clipboard content into mdast using the source-specific cleanup rules. */
export function clipboardToMdast(data: { html: string | null; plain: string | null }, o: { plainOnly?: boolean } = {}): Root {
  if (o.plainOnly || !data.html) return plainToMdast(data.plain ?? '');
  const source = detectPasteSource(data.html, data.plain);
  const tree = fromHtml(data.html, { fragment: true });
  if (source === 'word') markWordListMarkers(tree);
  cleanCommon(tree, source === 'google-docs' || source === 'word');
  if (source === 'google-docs') cleanGoogleDocs(tree);
  if (source === 'word') cleanWord(tree);
  if (source === 'confluence') cleanConfluence(tree);
  if (source === 'notion') cleanNotion(tree);
  const mdast = toMdast(tree) as Root;
  if (mdast.type !== 'root') return { type: 'root', children: [mdast as never] };
  if (mdast.children.length === 0 && data.plain) return plainToMdast(data.plain);
  return mdast;
}

/** TSV (spreadsheet fallback) → table; other plain text → one paragraph per line. */
export function plainToMdast(plain: string): Root {
  const text = plain.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const tsv = tsvTable(text);
  if (tsv) return { type: 'root', children: [tsv] };
  const children: Root['children'] = [];
  for (const line of text.split('\n')) if (line.trim()) children.push({ type: 'paragraph', children: [{ type: 'text', value: line }] });
  return { type: 'root', children };
}

function tsvTable(text: string): Root['children'][number] | null {
  const lines = text.split('\n');
  if (lines.length < 2 || !lines.every((l) => l.includes('\t'))) return null;
  const rows = lines.map((l) => l.split('\t'));
  const cols = Math.max(...rows.map((r) => r.length));
  if (cols < 2) return null;
  return {
    type: 'table',
    align: Array.from({ length: cols }, () => null),
    children: rows.map((r) => ({
      type: 'tableRow',
      children: Array.from({ length: cols }, (_v, i) => ({ type: 'tableCell', children: r[i]?.trim() ? [{ type: 'text', value: r[i]!.trim() }] : [] })),
    })),
  };
}

/** Heuristic: does plain text look like Markdown (headings, lists, fences, links, tables, emphasis)? */
export function looksLikeMarkdown(plain: string): boolean {
  const text = plain.replace(/\r\n?/g, '\n');
  if (!text.trim()) return false;
  const lines = text.split('\n');
  let score = 0;
  let listLines = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^#{1,6}\s+\S/.test(l)) score += 2;
    else if (/^\s*(```|~~~)/.test(l)) score += 2;
    else if (/^\s*([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?\S/.test(l)) listLines++;
    else if (/^\s*>\s?\S/.test(l)) score += 1;
    else if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i + 1]!)) score += 2;
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l) && i > 0) score += 1;
    if (/\[[^\]\n]+\]\((?:[^)\s]+)(?:\s+"[^"]*")?\)/.test(l)) score += 2;
    if (/!\[[^\]\n]*\]\([^)\s]+\)/.test(l)) score += 2;
    if (/(\*\*|__)(?=\S)[^*_\n]+?(?<=\S)\1/.test(l)) score += 1;
    if (/(^|[^`])`[^`\n]+`(?!`)/.test(l)) score += 1;
  }
  if (listLines >= 2 || (listLines === 1 && lines.length === 1)) score += 2;
  return score >= 2;
}

/** Does this HTML carry structure (otherwise a code editor's highlighted copy: prefer its Markdown text)? */
export function htmlHasStructure(html: string): boolean {
  return /<(p|h[1-6]|ul|ol|li|table|blockquote|strong|em|b|i|a|img|pre)[\s>]/i.test(html) && !/^\s*(<meta[^>]*>\s*)?<div[^>]*white-space:\s*pre/i.test(html);
}
