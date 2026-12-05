import type { Blockquote, Nodes } from 'mdast';
import { decodeCharacterReferences, detectAlert, parseFrontMatter, type ParsedDocument, type Range } from '@gitedit/markdown';
import { findIgnoreRegions, regionCovers } from './ignore';

/**
 * Markdown-aware prose extraction (CONTRACTS 3.3, FR-CHECK-12). Spelling, terminology, repeated words and the
 * leftover rules only look at prose: the text a reader reads, with every character mapped back to its source.
 *
 * Included: paragraphs, headings, list items, table cells, block quotes and alerts (without the `[!NOTE]` marker),
 * link text, image alt text, emphasis/strong/strikethrough content, footnote definitions, and the string values of
 * the front matter keys `title`, `description`, `summary` (configurable).
 *
 * Excluded: inline code, code/mermaid/math blocks, inline math, raw HTML (inline and block; text inside inline
 * `<code>`, `<kbd>`, `<samp>`, `<var>`, `<pre>`, `<script>`, `<style>` too), HTML comments, link destinations and
 * titles, autolinks and literal URLs/emails, front matter keys and other values, definitions, raw-syntax ranges
 * (`doc.raw`), emoji shortcodes (`:smile:`) and `<!-- gitedit-ignore spelling -->` … `<!-- gitedit-ignore-end -->`
 * regions. A character reference (`&eacute;`) contributes its decoded character, mapped to the reference.
 *
 * Runs: inline text joins across emphasis and links (`**Haus**tür` → "Haustür", a non-contiguous map); a soft line
 * break becomes a space (mapped to the `\n`); hard breaks, inline code, HTML, images and other atoms end a run.
 */
export interface ProseRun {
  readonly text: string;
  /** `map[i]` = source offset of `text[i]`; `map[text.length]` = source end of the last character. Non-decreasing. */
  readonly map: readonly number[];
  /** `ends[i]` = source offset just after `text[i]`'s source (after the whole `&eacute;` for an entity). */
  readonly ends: readonly number[];
}

export type ProseBlockKind = 'paragraph' | 'heading' | 'table-cell' | 'image-alt' | 'front-matter';

export interface ProseBlock {
  readonly runs: readonly ProseRun[];
  /** Language of this block when it differs from the page (reserved; not set yet). */
  readonly lang?: string;
  readonly kind: ProseBlockKind;
  /** Source range of the block (the paragraph, heading, cell, image or front matter value). */
  readonly range: Range;
}

export interface ExtractOptions {
  /** Front matter keys whose string values are prose. Default `title`, `description`, `summary`. */
  readonly frontMatterKeys?: readonly string[];
  /** Leave out `gitedit-ignore` regions that cover spelling (default `true`). */
  readonly ignoreRegions?: boolean;
}

export const DEFAULT_FRONT_MATTER_KEYS: readonly string[] = ['title', 'description', 'summary'];

const ENTITY_RE = /&(?:#[xX][0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/y;
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const CODE_TAGS = new Set(['code', 'kbd', 'samp', 'var', 'tt', 'pre', 'script', 'style', 'math', 'svg', 'textarea']);
const EMOJI_RE = /:[a-z0-9_+-]+:/g;

/** Source characters the aligner may step over: container prefixes and stripped whitespace. */
const SKIP_TEXT = /[ \t\n>]/;
/** In alt text and front matter values, markup and quoting characters too. */
const SKIP_LOOSE = /[ \t\n>*_~`[\]!'"|+-]/;

interface Aligned {
  readonly starts: number[];
  readonly ends: number[];
}

/**
 * Aligns a node value (what mdast decoded) with its source slice `[from, to)`: equal characters map one to one,
 * character references and backslash escapes map to their source, and container prefixes / stripped whitespace
 * are stepped over. `null` when the value is not a subsequence of the source in that sense.
 */
export function alignValue(value: string, text: string, from: number, to: number, skip: RegExp = SKIP_TEXT): Aligned | null {
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  let j = from;
  while (i < value.length) {
    if (j >= to) return null;
    const s = text[j]!;
    const v = value[i]!;
    if (s === '&') {
      ENTITY_RE.lastIndex = j;
      const m = ENTITY_RE.exec(text);
      if (m && m.index + m[0].length <= to) {
        const decoded = decodeCharacterReferences(m[0]);
        if (decoded !== m[0] && decoded.length > 0 && value.startsWith(decoded, i)) {
          for (let k = 0; k < decoded.length; k++) {
            starts.push(j);
            ends.push(j + m[0].length);
          }
          i += decoded.length;
          j += m[0].length;
          continue;
        }
      }
    }
    if (s === v) {
      starts.push(j);
      ends.push(j + 1);
      i++;
      j++;
      continue;
    }
    if (s === '\\' && j + 1 < to && text[j + 1] === v && ASCII_PUNCT.test(v)) {
      starts.push(j + 1);
      ends.push(j + 2);
      i++;
      j += 2;
      continue;
    }
    if (!skip.test(s)) return null;
    j++;
  }
  return { starts, ends };
}

/** A degenerate but valid map when alignment fails: every character maps to the start, the end to `to`. */
function fallbackAlign(value: string, from: number, to: number): Aligned {
  return { starts: Array.from({ length: value.length }, () => from), ends: Array.from({ length: value.length }, () => to) };
}

class RunBuilder {
  text = '';
  starts: number[] = [];
  ends: number[] = [];
}

interface Ctx {
  readonly text: string;
  /** Sorted, non-overlapping excluded source ranges. */
  readonly excluded: readonly Range[];
  readonly blocks: ProseBlock[];
}

function isExcluded(excluded: readonly Range[], offset: number): boolean {
  let lo = 0;
  let hi = excluded.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = excluded[mid]!;
    if (offset < r.from) hi = mid - 1;
    else if (offset >= r.to) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Merges ranges into a sorted, non-overlapping list. */
function mergeRanges(ranges: readonly Range[]): Range[] {
  const sorted = ranges.filter((r) => r.to > r.from).sort((a, b) => a.from - b.from || a.to - b.to);
  const out: Range[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) out[out.length - 1] = { from: last.from, to: Math.max(last.to, r.to) };
    else out.push({ from: r.from, to: r.to });
  }
  return out;
}

/** Collects runs for one block; splits at separators, excluded source characters and emoji shortcodes. */
class BlockBuilder {
  readonly runs: ProseRun[] = [];
  private cur = new RunBuilder();
  constructor(private readonly ctx: Ctx) {}

  push(value: string, aligned: Aligned): void {
    for (let i = 0; i < value.length; i++) {
      const start = aligned.starts[i]!;
      if (isExcluded(this.ctx.excluded, start)) {
        this.flush();
        continue;
      }
      const ch = value[i]!;
      this.cur.text += ch === '\n' || ch === '\r' ? ' ' : ch;
      this.cur.starts.push(start);
      this.cur.ends.push(aligned.ends[i]!);
    }
  }

  flush(): void {
    const r = this.cur;
    this.cur = new RunBuilder();
    if (r.text.length === 0) return;
    // Emoji shortcodes are not words.
    const cuts: Range[] = [];
    if (r.text.indexOf(':') >= 0) {
      EMOJI_RE.lastIndex = 0;
      for (let m = EMOJI_RE.exec(r.text); m; m = EMOJI_RE.exec(r.text)) cuts.push({ from: m.index, to: m.index + m[0].length });
    }
    let pos = 0;
    const emit = (from: number, to: number) => {
      if (to <= from) return;
      const text = r.text.slice(from, to);
      if (text.trim() === '') return;
      const starts = r.starts.slice(from, to);
      const ends = r.ends.slice(from, to);
      this.runs.push({ text, map: [...starts, ends[ends.length - 1]!], ends });
    };
    for (const c of cuts) {
      emit(pos, c.from);
      pos = c.to;
    }
    emit(pos, r.text.length);
  }
}

const rangeOfNode = (n: Nodes): Range | null => {
  const from = n.position?.start.offset;
  const to = n.position?.end.offset;
  return from === undefined || to === undefined ? null : { from, to };
};

function htmlTag(value: string): { name: string; closing: boolean; selfClosing: boolean } | null {
  const m = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)\b[^>]*?(\/?)>$/.exec(value.trim());
  return m ? { name: m[2]!.toLowerCase(), closing: m[1] === '/', selfClosing: m[3] === '/' } : null;
}

function textblock(ctx: Ctx, node: Nodes, kind: ProseBlockKind): void {
  const range = rangeOfNode(node);
  if (!range || !('children' in node)) return;
  const b = new BlockBuilder(ctx);
  const alts: Nodes[] = [];
  let codeTag: string | null = null;
  const visit = (n: Nodes): void => {
    switch (n.type) {
      case 'text': {
        if (codeTag) return;
        const r = rangeOfNode(n);
        if (!r) return;
        const aligned = alignValue(n.value, ctx.text, r.from, r.to) ?? fallbackAlign(n.value, r.from, r.to);
        b.push(n.value, aligned);
        return;
      }
      case 'emphasis':
      case 'strong':
      case 'delete':
      case 'linkReference':
        for (const c of n.children as Nodes[]) visit(c);
        return;
      case 'link': {
        const r = rangeOfNode(n);
        // Autolinks (`<https://…>`) and GFM literal URLs/emails are not prose.
        if (!r || ctx.text[r.from] !== '[') {
          b.flush();
          return;
        }
        for (const c of n.children as Nodes[]) visit(c);
        return;
      }
      case 'html': {
        b.flush();
        const tag = htmlTag(n.value);
        if (tag && CODE_TAGS.has(tag.name) && !tag.selfClosing) {
          if (!tag.closing && codeTag === null) codeTag = tag.name;
          else if (tag.closing && codeTag === tag.name) codeTag = null;
        }
        return;
      }
      case 'image':
      case 'imageReference':
        b.flush();
        alts.push(n);
        return;
      default:
        // inlineCode, inlineMath, break, footnoteReference and anything unknown end the run.
        b.flush();
    }
  };
  for (const c of node.children as Nodes[]) visit(c);
  b.flush();
  if (b.runs.length > 0) ctx.blocks.push({ runs: b.runs, kind, range });
  for (const img of alts) imageAlt(ctx, img);
}

function imageAlt(ctx: Ctx, node: Nodes): void {
  if (node.type !== 'image' && node.type !== 'imageReference') return;
  const alt = node.alt ?? '';
  const r = rangeOfNode(node);
  const rel = (node.data as { syntax?: { text?: readonly [number, number] } } | undefined)?.syntax?.text;
  if (!r || !rel || alt.trim() === '') return;
  const from = r.from + rel[0];
  const to = r.from + rel[1];
  const aligned = alignValue(alt, ctx.text, from, to, SKIP_LOOSE) ?? fallbackAlign(alt, from, to);
  const b = new BlockBuilder(ctx);
  b.push(alt, aligned);
  b.flush();
  if (b.runs.length > 0) ctx.blocks.push({ runs: b.runs, kind: 'image-alt', range: r });
}

function walkBlocks(ctx: Ctx, node: Nodes): void {
  switch (node.type) {
    case 'paragraph':
      textblock(ctx, node, 'paragraph');
      return;
    case 'heading':
      textblock(ctx, node, 'heading');
      return;
    case 'tableCell':
      textblock(ctx, node, 'table-cell');
      return;
    case 'code':
    case 'math':
    case 'html':
    case 'yaml':
    case 'definition':
    case 'thematicBreak':
      return;
    default:
      if ('children' in node) for (const c of node.children as Nodes[]) walkBlocks(ctx, c);
  }
}

function frontMatterBlocks(ctx: Ctx, doc: ParsedDocument, keys: readonly string[]): void {
  if (!doc.frontMatter || keys.length === 0) return;
  const fm = parseFrontMatter(doc.text);
  if (!fm) return;
  for (const entry of fm.entries) {
    if (!keys.includes(entry.key) || typeof entry.value !== 'string' || !entry.valueRange || entry.value.trim() === '') continue;
    const { from, to } = entry.valueRange;
    let start = from;
    // Block scalars: the value starts on the line after the `|` / `>` header.
    if (entry.style === 'block-literal' || entry.style === 'block-folded') {
      const nl = ctx.text.indexOf('\n', from);
      if (nl < 0 || nl >= to) continue;
      start = nl + 1;
    } else if (entry.style !== 'plain' && entry.style !== 'single-quoted' && entry.style !== 'double-quoted') continue;
    // A block scalar's final line break (clip/keep chomping) has no source inside the value range.
    const value = start === from ? entry.value : entry.value.replace(/\s+$/, '');
    const aligned =
      (entry.style === 'double-quoted' && ctx.text.slice(from, to).includes('\\') ? null : alignValue(value, ctx.text, start, to, SKIP_LOOSE)) ??
      fallbackAlign(value, from, to);
    const b = new BlockBuilder(ctx);
    b.push(value, aligned);
    b.flush();
    if (b.runs.length > 0) ctx.blocks.push({ runs: b.runs, kind: 'front-matter', range: { from, to } });
  }
}

/** Source ranges that are never prose: raw syntax, alert markers and (optionally) spelling ignore regions. */
function excludedRanges(doc: ParsedDocument, ignoreRegions: boolean): Range[] {
  const ranges: Range[] = (doc.raw ?? []).map((r) => r.range);
  for (const b of doc.blocks) {
    if (b.kind !== 'alert') continue;
    const alert = detectAlert(b.node as Blockquote, doc.text);
    if (alert) ranges.push(alert.markerRange);
  }
  if (ignoreRegions) for (const r of findIgnoreRegions(doc)) if (regionCovers(r, 'spelling/misspelled', 'spelling')) ranges.push(r.range);
  return mergeRanges(ranges);
}

/** The prose of a parsed page, block by block in document order (front matter values first). */
export function extractProse(doc: ParsedDocument, o: ExtractOptions = {}): ProseBlock[] {
  const ctx: Ctx = { text: doc.text, excluded: excludedRanges(doc, o.ignoreRegions ?? true), blocks: [] };
  frontMatterBlocks(ctx, doc, o.frontMatterKeys ?? DEFAULT_FRONT_MATTER_KEYS);
  for (const c of doc.mdast.children as Nodes[]) walkBlocks(ctx, c);
  return ctx.blocks;
}

/** Source range of `run.text[from, to)`. */
export function runSourceRange(run: ProseRun, from: number, to: number): Range {
  return { from: run.map[from]!, to: Math.max(run.map[from]!, run.ends[to - 1]!) };
}

/** `true` when `run.text[from, to)` is written exactly like that in the source (no markup, entity or line break). */
export function isVerbatim(text: string, run: ProseRun, from: number, to: number): boolean {
  const r = runSourceRange(run, from, to);
  return r.to - r.from === to - from && text.slice(r.from, r.to) === run.text.slice(from, to);
}
