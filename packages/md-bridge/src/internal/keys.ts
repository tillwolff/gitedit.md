import type { Mark, Node as PMNode } from 'prosemirror-model';
import { normalizeIdentifier } from './defs';

/**
 * Semantic keys: what a node *means* in GitHub-rendered Markdown, independent of how it is written.
 *
 * Validation compares the key of the ProseMirror node with the key of the projection of the re-parsed bytes
 * (IMPLEMENTATION 3.4 step 2.3). Normalizations (things Markdown cannot encode or that render identically):
 * - whitespace in text collapses (HTML does too); leading/trailing whitespace of a textblock and around hard
 *   breaks is dropped;
 * - emphasis/strong/strike on whitespace at the edges of a mark run is dropped (printers move it outside); marks
 *   on hard breaks and code on inline atoms (images, math, HTML) are dropped;
 * - literal autolinks (`www.x.com`) are plain text (GitHub autolinks the text either way);
 * - empty paragraphs are dropped (Markdown has none);
 * - an alert without content means the same as a blockquote showing its `[!TYPE]` marker;
 * - style attributes (bullet, fence, heading style, ...) and block ids are ignored.
 */

const SEP = '\u0002';

/** Key of an inline atom node (image, math, footnote reference, raw span, hard break). Also the diff key. */
export function inlineAtomKey(node: PMNode): string {
  const a = node.attrs;
  switch (node.type.name) {
    case 'image':
      return `\u0003img${SEP}${a['src']}${SEP}${a['alt']}${SEP}${a['title'] ?? ''}${SEP}${a['width'] ?? ''}${SEP}${a['height'] ?? ''}`;
    case 'math_inline':
      return `\u0003m${SEP}${a['tex']}`;
    case 'footnote_ref':
      return `\u0003fn${SEP}${normalizeIdentifier(String(a['label']))}`;
    case 'raw_inline':
      return `\u0003r${SEP}${a['source']}`;
    case 'hard_break':
      return '\u0003br';
    default:
      return `\u0003${node.type.name}${SEP}${JSON.stringify(a)}`;
  }
}

function markKey(m: Mark): string {
  switch (m.type.name) {
    case 'link':
      return `l(${m.attrs['href']}${SEP}${m.attrs['title'] ?? ''})`;
    case 'em':
      return 'e';
    case 'strong':
      return 's';
    case 'strike':
      return 'd';
    case 'code':
      return 'c';
    default:
      return m.type.name;
  }
}

interface Item {
  /** A character (text) or an atom key. */
  readonly t: string;
  readonly atom: boolean;
  readonly code: boolean;
  marks: string[];
}

const isWs = (s: string): boolean => s === ' ' || s === '\t' || s === '\n' || s === '\r';

/** Semantic key of a textblock's inline content. */
export function inlineKey(node: PMNode): string {
  const items: Item[] = [];
  node.forEach((child) => {
    const marks: string[] = [];
    let code = false;
    for (const m of child.marks) {
      if (m.type.name === 'link' && m.attrs['kind'] === 'literal') continue;
      if (m.type.name === 'code') code = true;
      marks.push(markKey(m));
    }
    if (child.isText) {
      const s = child.text ?? '';
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]!;
        items.push({ t: !code && isWs(ch) ? ' ' : ch, atom: false, code, marks: marks.slice() });
      }
    } else {
      // Marks on a hard break, and code on any inline atom (a code span's content is literal text), have no encoding.
      items.push({ t: inlineAtomKey(child), atom: true, code: false, marks: child.type.name === 'hard_break' ? [] : marks.filter((m) => m !== 'c') });
    }
  });
  // Hard breaks at the start or end of a textblock have no encoding (a trailing `\` is a literal backslash).
  for (;;) {
    let k = 0;
    while (k < items.length && !items[k]!.atom && !items[k]!.code && items[k]!.t === ' ') k++;
    if (k < items.length && items[k]!.t === '\u0003br') items.splice(0, k + 1);
    else break;
  }
  for (;;) {
    let k = items.length - 1;
    while (k >= 0 && !items[k]!.atom && !items[k]!.code && items[k]!.t === ' ') k--;
    if (k >= 0 && items[k]!.t === '\u0003br') items.splice(k);
    else break;
  }
  // Drop whitespace at the edges and around hard breaks; collapse runs.
  const out: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (!it.atom && !it.code && it.t === ' ') {
      const prev = out[out.length - 1];
      if (!prev || prev.t === '\u0003br' || (!prev.atom && !prev.code && prev.t === ' ')) continue;
      let k = i + 1;
      while (k < items.length && !items[k]!.atom && !items[k]!.code && items[k]!.t === ' ') k++;
      const next = items[k];
      if (!next || next.t === '\u0003br') {
        i = k - 1;
        continue;
      }
    }
    out.push(it);
  }
  // Emphasis-like marks on whitespace at run edges carry no meaning.
  for (const mk of ['e', 's', 'd']) {
    let i = 0;
    while (i < out.length) {
      if (!out[i]!.marks.includes(mk)) {
        i++;
        continue;
      }
      let j = i;
      while (j < out.length && out[j]!.marks.includes(mk)) j++;
      for (let k = i; k < j && isPlainSpace(out[k]!); k++) out[k]!.marks = out[k]!.marks.filter((x) => x !== mk);
      for (let k = j - 1; k >= i && isPlainSpace(out[k]!); k--) out[k]!.marks = out[k]!.marks.filter((x) => x !== mk);
      i = j;
    }
  }
  let key = '';
  let prevMarks = '\u0000';
  for (const it of out) {
    const mk = it.marks.length > 1 ? [...it.marks].sort().join(',') : (it.marks[0] ?? '');
    if (mk !== prevMarks) {
      key += `${SEP}[${mk}]`;
      prevMarks = mk;
    }
    key += it.t;
  }
  return key;
}

/** Unicode whitespace (CommonMark: Zs, tab, line feed, form feed, carriage return): a delimiter next to it cannot
 * open or close emphasis, so a mark on it at the edge of a run has no encoding. */
const isPlainSpace = (it: Item): boolean => !it.atom && !it.code && /^[\t\n\f\r\p{Zs}]$/u.test(it.t);

/**
 * `true` for a paragraph without content: nothing, whitespace or hard breaks only (Markdown cannot encode it; it is
 * printed as nothing and projected as a phantom paragraph while the user keeps typing).
 */
export function isEmptyParagraph(node: PMNode): boolean {
  if (node.type.name !== 'paragraph') return false;
  if (node.childCount === 0) return true;
  let empty = true;
  node.forEach((c) => {
    if (!empty) return;
    if (c.type.name === 'hard_break') return;
    if (!c.isText) empty = false;
    // Whitespace in a code span is content (`` ` ` ``).
    else if (/[^ \t\n]/.test(c.text ?? '') || c.marks.some((m) => m.type.name === 'code')) empty = false;
  });
  return empty;
}

/** Is the first block of `node` that has content a paragraph (a task item's text)? */
export function startsWithText(node: PMNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (!isEmptyParagraph(c)) return c.type.name === 'paragraph';
  }
  return false;
}

function childrenKey(node: PMNode): string {
  const parts: string[] = [];
  node.forEach((c) => {
    if (isEmptyParagraph(c)) return;
    parts.push(blockKey(c));
  });
  return `[${parts.join(SEP)}]`;
}

/** Semantic key of a block node (recursive). */
export function blockKey(node: PMNode): string {
  const a = node.attrs;
  switch (node.type.name) {
    case 'doc':
      return `doc${childrenKey(node)}`;
    case 'paragraph':
      return `p(${inlineKey(node)})`;
    case 'heading':
      return `h${a['level']}(${inlineKey(node)})`;
    case 'blockquote':
      return `bq${childrenKey(node)}`;
    case 'alert': {
      const kids = childrenKey(node);
      if (kids === '[]') return `bq[p(${SEP}[][!${String(a['alertType']).toUpperCase()}])]`;
      return `al(${String(a['alertType']).toUpperCase()})${kids}`;
    }
    case 'bullet_list':
      return `ul(${a['tight'] ? 't' : 'l'})${childrenKey(node)}`;
    case 'ordered_list':
      return `ol(${a['start']},${a['tight'] ? 't' : 'l'})${childrenKey(node)}`;
    case 'list_item':
      return `li${childrenKey(node)}`;
    case 'task_item': {
      const kids = childrenKey(node);
      // An empty task item has no encoding: `- [ ]` alone is a list item showing "[ ]" (until text is typed). Neither
      // has one without text in front of its other blocks: they follow that line.
      const box = `p(${SEP}[][${a['checked'] ? 'x' : ' '}])`;
      if (kids === '[]') return `li[${box}]`;
      if (!startsWithText(node)) return `li[${box}${SEP}${kids.slice(1)}`;
      return `ti(${a['checked'] ? 'x' : ' '})${kids}`;
    }
    case 'code_block':
      return `code(${String(a['info']).trim()})${node.textContent}`;
    case 'mermaid':
      return `mermaid(${String(a['info']).trim()})${node.textContent}`;
    case 'math_block':
      return `math(${node.textContent})`;
    case 'horizontal_rule':
      return 'hr';
    case 'table': {
      const rows: string[] = [];
      const align: string[] = [];
      node.forEach((row, _o, r) => {
        const cells: string[] = [];
        row.forEach((cell) => {
          if (r === 0) align.push(String(cell.attrs['align'] ?? ''));
          cells.push(`${cell.type.name === 'table_header' ? 'th' : 'td'}(${inlineKey(cell)})`);
        });
        rows.push(`r(${cells.join(SEP)})`);
      });
      return `t(${align.join(',')})[${rows.join(SEP)}]`;
    }
    case 'raw_block':
      // A conflict region (FR-GIT-03) means its region, not raw syntax with the same bytes.
      return a['kind'] === 'conflict' ? `conflict(${a['source']})` : `raw(${a['source']})`;
    case 'details':
      return `det(${a['summary'] ?? ''})${childrenKey(node)}`;
    case 'front_matter':
      return `fm(${a['source']})`;
    case 'footnote_definition':
      return `fd(${normalizeIdentifier(String(a['label']))})${childrenKey(node)}`;
    default:
      return `${node.type.name}(${JSON.stringify(a)})${node.isLeaf ? '' : childrenKey(node)}`;
  }
}

/** Keys of the top-level children of a document (empty paragraphs dropped). */
export function topLevelKeys(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((c) => {
    if (!isEmptyParagraph(c)) out.push(blockKey(c));
  });
  return out;
}
