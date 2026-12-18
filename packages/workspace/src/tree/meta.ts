import { isGitEditError } from '@gitedit/platform';
import { tryDecode } from '@gitedit/text';
import { extractTitle as mdExtractTitle, FRONT_MATTER_YAML, PARSER_VERSION, readYamlValue, scanFrontMatter as mdScanFrontMatter } from '@gitedit/markdown';
import type { TitleSource } from '../config';
import type { PageMeta } from '../tree';

/**
 * Page metadata extraction for the tree (FR-TREE-03 titles, FR-TREE-04 `order`, FR-TREE-14 drafts, folder index
 * descriptions). Fast path: a flat front matter scan plus a line scanner for the first H1; `yaml.parse` only when a
 * wanted key has a complex value (IMPLEMENTATION 3.8 "Front matter fast path").
 *
 * `@gitedit/markdown` helpers are used when they are implemented: `scanFrontMatter` for the front matter, and
 * `extractTitle` on the *heading line only* (inline markup stripping), so the cost stays bounded for 5,000 pages.
 * Until they are, the minimal extraction here is used.
 */

/** Part of every metadata cache key; bump when extraction results change. */
export const META_SCANNER_VERSION = 'meta-3';

export interface MetaProfile {
  readonly titleSource: TitleSource;
  readonly orderKey: string;
}

/** Cache profile: scanner and parser versions (the `@gitedit/markdown` helpers take part) plus the config keys used. */
export function metaProfileKey(p: MetaProfile): string {
  return `${META_SCANNER_VERSION}|${PARSER_VERSION}|${p.titleSource}|${p.orderKey}`;
}

/** Bytes read from disk per page for metadata (front matter + first H1 live at the top). */
export const META_HEAD_BYTES = 64 * 1024;

/**
 * The most characters (UTF-16 units) of a heading's source text that become a title in the tree (R3-14). The text
 * goes to the Markdown parser to lose its inline markup, and the parser's time for one run of inline text grows with
 * the square of its length for some texts (32,000 characters of `*_`: 8 s; under 10 ms at this length). Nobody reads
 * a longer title in a tree: a heading with more text shows its first characters and `…`. The addresses of links and
 * images and HTML tags do not count: they are what makes a real heading long, and no title shows them.
 */
export const MAX_TITLE_SOURCE = 256;

/**
 * The most characters (UTF-16 units) of front matter that the tree hands to the YAML reader (R3-14). Lines of
 * `key: value` are read by the scanner at any length; only front matter with more than that (a nested mapping, a
 * block scalar, an alias) goes to the YAML library, and only when the title, description, status, draft or order
 * key is not among the scanned lines. The library's time grows with the text but is up to 17 ms per KB for a text
 * with a mistake in every line (64 KB: a second, for one page), under 100 ms at this length. Longer front matter of
 * that kind gives the tree the values of its scanned lines alone.
 */
export const MAX_FULL_PARSED_FRONT_MATTER = 8 * 1024;

/**
 * The most headings of one page that go to the Markdown parser while the tree looks for the page's title (R3-14).
 * A call costs about 40 µs however short the heading is, and only a heading without any text is followed by
 * another: the first 64 KB of a page hold 10,000 headings of markup alone (`# <a>`), half a second for that page.
 * Headings after these lose their markup by the expressions of this file, as every heading the parser reads as
 * empty does.
 */
export const MAX_PARSED_HEADINGS = 32;

/**
 * Decodes the head of a file for scanning. Truncated input is cut at the last line break, so no UTF-8 sequence is
 * split. Returns `null` for binary or undecodable content.
 */
export function decodeHead(bytes: Uint8Array, maxBytes = META_HEAD_BYTES): string | null {
  let b = bytes;
  if (b.length > maxBytes) {
    let end = maxBytes;
    while (end > 0 && b[end - 1] !== 0x0a) end--;
    b = b.subarray(0, end || maxBytes);
  }
  return tryDecode(b)?.text ?? null;
}

export function extractPageMeta(text: string, profile: MetaProfile): PageMeta {
  const wanted = ['title', 'description', 'status', 'draft', profile.orderKey];
  const fm = scanFront(text, wanted);
  const values = fm.values;
  let title: string | null = null;
  let titleSource: 'frontmatter' | 'h1' | null = null;
  if (profile.titleSource === 'frontmatter-h1-filename') {
    const t = values['title'];
    if (typeof t === 'string' && t.trim() !== '') {
      title = collapse(t);
      titleSource = 'frontmatter';
    } else if (typeof t === 'number') {
      title = String(t);
      titleSource = 'frontmatter';
    }
  }
  if (title === null && profile.titleSource !== 'filename') {
    const h1 = findH1(text, fm.bodyStart);
    if (h1 !== null && h1 !== '') {
      title = h1;
      titleSource = 'h1';
    }
  }
  const d = values['description'];
  const o = values[profile.orderKey];
  const status = values['status'];
  return {
    title,
    titleSource,
    description: typeof d === 'string' && d.trim() !== '' ? collapse(d) : null,
    order: typeof o === 'number' && Number.isFinite(o) ? o : typeof o === 'string' && /^-?\d+(\.\d+)?$/.test(o.trim()) ? Number(o) : null,
    draft: (typeof status === 'string' && /^(draft|wip|work in progress)$/i.test(status.trim())) || values['draft'] === true,
  };
}

// --- front matter ---------------------------------------------------------------------------------------------

type FmValue = string | number | boolean | null | readonly unknown[] | Readonly<Record<string, unknown>>;

interface FrontScan {
  readonly values: Readonly<Record<string, FmValue>>;
  /** Offset where the Markdown body starts (after the closing fence). */
  readonly bodyStart: number;
}

let mdScanState: 'unknown' | 'ok' | 'missing' = 'unknown';

function scanFront(text: string, wanted: readonly string[]): FrontScan {
  const block = frontMatterBlock(text);
  if (!block) return { values: {}, bodyStart: 0 };
  if (mdScanState !== 'missing') {
    try {
      const r = mdScanFrontMatter(text);
      mdScanState = 'ok';
      if (r.present) {
        let values = r.values as Record<string, FmValue>;
        if (r.needsFullParse && wanted.some((k) => !(k in values))) values = { ...fullParse(r.raw), ...values };
        return { values, bodyStart: r.range?.to ?? block.end };
      }
      return { values: {}, bodyStart: block.end };
    } catch (err) {
      if (isGitEditError(err, 'NOT_IMPLEMENTED')) mdScanState = 'missing';
      // Any other failure: fall through to the local scanner for this file.
    }
  }
  const raw = text.slice(block.valueStart, block.valueEnd);
  const flat = scanFlat(raw, wanted);
  return { values: flat.complex ? { ...flat.values, ...fullParse(raw) } : flat.values, bodyStart: block.end };
}

/** The `---` block at offset 0, closed by a line that is exactly `---` or `...`. */
function frontMatterBlock(text: string): { valueStart: number; valueEnd: number; end: number } | null {
  if (!text.startsWith('---')) return null;
  const firstNl = text.indexOf('\n');
  if (firstNl < 0 || text.slice(3, firstNl).trim() !== '') return null;
  let i = firstNl + 1;
  while (i <= text.length) {
    const nl = text.indexOf('\n', i);
    const line = text.slice(i, nl < 0 ? text.length : nl);
    if (line.trimEnd() === '---' || line.trimEnd() === '...') return { valueStart: firstNl + 1, valueEnd: i, end: nl < 0 ? text.length : nl + 1 };
    if (nl < 0) return null;
    i = nl + 1;
  }
  return null;
}

// --- one line, without regular expressions that take the square of its length (R3-14) ---------------------------
//
// The tree reads the start of every page of a repository, which is text somebody else may have written. Five
// expressions here took the square of a line's length (a heading of `a`, 64,000 spaces and `b`: 3.4 s), two of them
// the cube for a line that ends in a line separator (U+2028): a lazy `(.*?)` before `[ \t]*$` tries the rest of the
// line at every length, an expression without `^` starts again inside every run of spaces, and `(.*)$` after a
// repeat gives the repeat back character by character when `.` stops at a character it does not match. The
// functions below read the same lines in one pass and give what the expressions gave for every input
// (`test/tree-meta-lines.test.ts` holds each against its expression).
//
// The expressions that are left in this file are tried at one start only (they begin with `^`) or look for a fixed
// number of characters, and none has two neighbouring repeats over the same characters: each takes time that grows
// with the line. The exception is `stripInlineLocal`: its expressions take the square of a heading's length, which
// is `MAX_TITLE_SOURCE` characters at most.

const isBlank = (ch: string | undefined): boolean => ch === ' ' || ch === '\t';

/** The characters that `.` of a regular expression does not match (a line of a page holds no `\n`). */
const LINE_BREAK_CHARS = ['\n', '\r', '\u2028', '\u2029'] as const;
const LINE_BREAK_CHAR = /[\n\r\u2028\u2029]/;

/** `s` from `from` on, without the spaces and tabs at both ends. */
function trimBlank(s: string, from: number): string {
  let start = from;
  let end = s.length;
  while (start < end && isBlank(s[start])) start++;
  while (end > start && isBlank(s[end - 1])) end--;
  return s.slice(start, end);
}

/**
 * The key and the value of a flat front matter line, or `null`: what
 * `/^([A-Za-z0-9_][\w.-]*)[ \t]*:(?:[ \t]+(.*?))?[ \t]*$/` matched, with `''` for a value that is not there.
 */
export function matchFlatLine(line: string): { readonly key: string; readonly value: string } | null {
  const key = /^[A-Za-z0-9_][\w.-]*/.exec(line)?.[0];
  if (key === undefined) return null;
  let i = key.length;
  while (isBlank(line[i])) i++;
  if (line[i] !== ':') return null;
  i++;
  if (i === line.length) return { key, value: '' };
  if (!isBlank(line[i])) return null;
  const value = trimBlank(line, i);
  return LINE_BREAK_CHAR.test(value) ? null : { key, value };
}

/**
 * A plain value without its comment (spaces or tabs, `#`, and the rest): what `v.replace(/[ \t]+#.*$/, '')` gave.
 * The comment starts at the first run of spaces before a `#` that no line separator follows (`.*$` ends there).
 */
export function stripFlatComment(v: string): string {
  let from = 0;
  for (const ch of LINE_BREAK_CHARS) from = Math.max(from, v.lastIndexOf(ch) + 1);
  let run = -1;
  for (let i = from; i < v.length; i++) {
    const ch = v[i];
    if (isBlank(ch)) {
      if (run < 0) run = i;
    } else if (ch === '#' && run >= 0) return v.slice(0, run);
    else run = -1;
  }
  return v;
}

/**
 * An ATX heading line (`t` has no white space at its start): its level and its text without the spaces and tabs
 * around it, or `null`. What `/^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/` matched, with `''` for a text that is not there.
 */
export function matchAtxHeading(t: string): { readonly level: number; readonly content: string } | null {
  let level = 0;
  while (level < t.length && t[level] === '#') level++;
  if (level === 0 || level > 6) return null;
  if (level === t.length) return { level, content: '' };
  if (!isBlank(t[level])) return null;
  const content = trimBlank(t, level);
  return LINE_BREAK_CHAR.test(content) ? null : { level, content };
}

/**
 * A heading's text without its closing sequence (`# Title ##`): what `content.replace(/(?:^|[ \t]+)#+$/, '')` gave.
 * The `#` at the end go, with the spaces and tabs before them, when such a space or the start of the text is before
 * them.
 */
export function stripClosingHashes(content: string): string {
  let hashes = content.length;
  while (hashes > 0 && content[hashes - 1] === '#') hashes--;
  if (hashes === content.length) return content;
  let end = hashes;
  while (end > 0 && isBlank(content[end - 1])) end--;
  return end === hashes && hashes > 0 ? content : content.slice(0, end);
}

/**
 * The line that opens a code fence (`t` has no white space at its start): the fence's character, its length and
 * the text after it, or `null`. What `/^(`{3,}|~{3,})(.*)$/` matched.
 */
export function matchFenceOpen(t: string): { readonly ch: string; readonly len: number; readonly info: string } | null {
  const ch = t[0];
  if (ch !== '`' && ch !== '~') return null;
  let len = 1;
  while (len < t.length && t[len] === ch) len++;
  if (len < 3) return null;
  const info = t.slice(len);
  return LINE_BREAK_CHAR.test(info) ? null : { ch, len, info };
}

/** Flat `key: scalar` lines. `complex` when a wanted key needs a YAML parser (block scalar, nested value, anchor). */
function scanFlat(raw: string, wanted: readonly string[]): { values: Record<string, FmValue>; complex: boolean } {
  const values: Record<string, FmValue> = {};
  let complex = false;
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = matchFlatLine(line);
    if (!m) continue;
    const key = m.key;
    if (!wanted.includes(key)) continue;
    const v = m.value;
    if (v === '' || v.startsWith('#')) {
      const next = lines[i + 1];
      if (next !== undefined && /^[ \t]+\S|^-[ \t]/.test(next)) complex = true;
      else values[key] = null;
      continue;
    }
    const parsed = parseFlatScalar(v);
    if (parsed === COMPLEX) complex = true;
    else values[key] = parsed;
  }
  return { values, complex };
}

const COMPLEX = Symbol('complex');

function parseFlatScalar(v: string): FmValue | typeof COMPLEX {
  const c = v[0];
  if (c === '|' || c === '>' || c === '&' || c === '*' || c === '!' || c === '{' || c === '%' || c === '@' || c === '`') return COMPLEX;
  if (c === '"') {
    const end = closingDoubleQuote(v);
    if (end < 0) return COMPLEX;
    try {
      return JSON.parse(v.slice(0, end + 1)) as string;
    } catch {
      return COMPLEX;
    }
  }
  if (c === "'") {
    let out = '';
    for (let i = 1; i < v.length; i++) {
      if (v[i] === "'") {
        if (v[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        const rest = v.slice(i + 1).trim();
        return rest === '' || rest.startsWith('#') ? out : COMPLEX;
      }
      out += v[i];
    }
    return COMPLEX;
  }
  if (c === '[') {
    const end = v.lastIndexOf(']');
    if (end < 0) return COMPLEX;
    const inner = v.slice(1, end).trim();
    if (inner === '') return [];
    if (/["'[\]{}]/.test(inner)) return COMPLEX;
    return inner.split(',').map((s) => s.trim());
  }
  const plain = stripFlatComment(v).trim();
  if (/^(true|True|TRUE)$/.test(plain)) return true;
  if (/^(false|False|FALSE)$/.test(plain)) return false;
  if (/^(null|Null|NULL|~)$/.test(plain)) return null;
  if (/^[-+]?(\d+|\d*\.\d+)$/.test(plain)) return Number(plain);
  return plain;
}

function closingDoubleQuote(v: string): number {
  for (let i = 1; i < v.length; i++) {
    if (v[i] === '\\') i++;
    else if (v[i] === '"') return i;
  }
  return -1;
}

/**
 * The values of front matter that is more than lines of `key: value`, by the YAML reader; none when it is not valid
 * YAML or longer than {@link MAX_FULL_PARSED_FRONT_MATTER}.
 */
function fullParse(raw: string): Record<string, FmValue> {
  if (raw.length > MAX_FULL_PARSED_FRONT_MATTER) return {};
  const read = readYamlValue(raw, { maxAliasCount: 50 }, FRONT_MATTER_YAML);
  const v = read.ok ? read.value : null;
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, FmValue>) : {};
}

// --- first H1 -------------------------------------------------------------------------------------------------

/**
 * First level-1 heading (ATX `# x` or setext `x\n===`), skipping fenced code and HTML comments. Inline markup is
 * stripped (by the Markdown parser for the first {@link MAX_PARSED_HEADINGS} headings that need it). Returns `null`
 * when there is none.
 */
export function findH1(text: string, from = 0): string | null {
  const budget: ParseBudget = { left: MAX_PARSED_HEADINGS };
  let fence: { ch: string; len: number } | null = null;
  let inComment = false;
  let paragraph: string[] = [];
  let pos = from;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const line = text.slice(pos, nl < 0 ? text.length : nl);
    pos = nl < 0 ? text.length + 1 : nl + 1;
    const indent = leadingIndent(line);
    const t = line.trimStart();
    if (fence) {
      const m = /^(`{3,}|~{3,})[ \t]*$/.exec(t);
      if (indent < 4 && m && m[1]![0] === fence.ch && m[1]!.length >= fence.len) fence = null;
      continue;
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      paragraph = [];
      continue;
    }
    if (t === '') {
      paragraph = [];
      continue;
    }
    if (indent >= 4) {
      if (paragraph.length) paragraph.push(t); // lazy continuation
      continue;
    }
    const f = matchFenceOpen(t);
    if (f && !(f.ch === '`' && f.info.includes('`'))) {
      fence = { ch: f.ch, len: f.len };
      paragraph = [];
      continue;
    }
    if (t.startsWith('<!--')) {
      if (!t.includes('-->')) inComment = true;
      paragraph = [];
      continue;
    }
    if (t[0] === '#') {
      const m = matchAtxHeading(t);
      if (m) {
        if (m.level === 1) {
          const content = stripClosingHashes(m.content).trim();
          const title = stripInline(content, budget);
          if (title !== '') return title;
        }
        paragraph = [];
        continue;
      }
    }
    if (/^=+[ \t]*$/.test(t) && paragraph.length) {
      const title = stripInline(paragraph.join(' ').trim(), budget);
      if (title !== '') return title;
      paragraph = [];
      continue;
    }
    if (/^(?:[-*+][ \t]|\d{1,9}[.)][ \t]|>|\||-{3,}[ \t]*$|\*{3,}[ \t]*$|_{3,}[ \t]*$)/.test(t)) {
      paragraph = [];
      continue;
    }
    paragraph.push(t);
  }
  return null;
}

function leadingIndent(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
}

/** How many headings of the page being read may still go to the Markdown parser. */
interface ParseBudget {
  left: number;
}

let mdTitleState: 'unknown' | 'ok' | 'missing' = 'unknown';
const SENTINEL = '\u0000';

/** The most `(` inside one another in the address of a link: more are no link for the Markdown parser either. */
const MAX_ADDRESS_DEPTH = 32;

/** Where the code span that opens with the backticks at `open` ends (behind its closing backticks), or -1 without them. */
function codeSpanEnd(src: string, open: number): number {
  let length = 1;
  while (src.charCodeAt(open + length) === 96) length++;
  // A run of another length does not close the span. Each length is looked for in vain at most once in a heading:
  // after that, no run of it is left.
  for (let j = src.indexOf('`', open + length); j >= 0;) {
    let end = j + 1;
    while (src.charCodeAt(end) === 96) end++;
    if (end - j === length) return end;
    j = src.indexOf('`', end);
  }
  return -1;
}

/** Where the address of a link ends whose `(` is at `open` (behind its `)`), or -1 when it has no end in `src`. */
function addressEnd(src: string, open: number): number {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    const c = src.charCodeAt(j);
    if (c === 92) j++;
    else if (c === 40) {
      if (++depth > MAX_ADDRESS_DEPTH) return -1;
    } else if (c === 41 && --depth === 0) return j + 1;
  }
  return -1;
}

/**
 * Where the HTML tag (or `<https://…>`) that opens at `open` ends (behind its `>`), or -1 when `src` has no `>`
 * behind `open`. A `>` inside a quoted attribute value does not end the tag.
 */
function tagEnd(src: string, open: number): number {
  for (let j = open + 1; j < src.length; j++) {
    const c = src.charCodeAt(j);
    if (c === 62) return j + 1;
    if (c === 34 || c === 39) {
      const close = src.indexOf(src[j]!, j + 1);
      // A quote without its end: the tag ends at its first `>`.
      if (close < 0) break;
      j = close;
    }
  }
  const first = src.indexOf('>', open + 1);
  return first < 0 ? -1 : first + 1;
}

/** `<https://example.org>` and `<name@example.org>`: shown as their text, unlike an HTML tag. */
const AUTOLINK = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>$/;

/** What stands for the address of a link or image in a shortened heading: `[text](#)`. */
const SHORT_ADDRESS = '](#)';

/**
 * How far past {@link MAX_TITLE_SOURCE} a shortened heading may go with the ends of links (two of them: a linked
 * image at the cut is closed, `[![alt](#)](#)`, and shows no brackets).
 */
const ADDRESS_ROOM = 2 * SHORT_ADDRESS.length;

/**
 * The start of a heading's source text of more than {@link MAX_TITLE_SOURCE} characters, for the Markdown parser:
 * up to that many characters that can be text of the title. What makes a real heading long is mostly what a title
 * never shows (the addresses of badges, of a logo, of a link), so before the cut the address of a link or image
 * becomes `#` and an HTML tag or comment is left out; a code span, `<https://…>` and a character after a backslash
 * are kept as written. `cut` says whether something that was kept so far is left out behind the result.
 *
 * One pass over the text: each search for the end of an address, a tag or a code span either finds it and goes on
 * behind it, or fails at most a few times in a heading (an address at 32 `(` inside one another, a tag and a comment
 * once, a code span once per length). A surrogate pair and a backslash with its character are not cut in two, and
 * the end of a link is added past the limit: the result is at most {@link ADDRESS_ROOM} characters longer.
 */
function shortenTitleSource(src: string): { head: string; cut: boolean } {
  let head = '';
  /** How many `[` are waiting for their `]`. */
  let brackets = 0;
  let noTagEnd = false;
  let noCommentEnd = false;
  let i = 0;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    // What this step keeps, where the next one starts, and whether a part of what is kept may stand without the rest.
    let kept = src[i]!;
    let next = i + 1;
    let parts = false;
    if (c === 92 && i + 1 < src.length) {
      kept = src.slice(i, i + 2);
      next = i + 2;
    } else if (c === 96) {
      const end = codeSpanEnd(src, i);
      if (end >= 0) {
        kept = src.slice(i, end);
        next = end;
        parts = true;
      }
    } else if (c === 91) {
      brackets++;
    } else if (c === 93 && brackets > 0) {
      // The `]` of a `[` before it; behind any other one, `(…)` is text.
      brackets--;
      const end = src.charCodeAt(i + 1) === 40 ? addressEnd(src, i + 1) : -1;
      if (end >= 0) {
        kept = SHORT_ADDRESS;
        next = end;
      }
    } else if (c === 60 && src.startsWith('<!--', i)) {
      const end = noCommentEnd ? -1 : src.indexOf('-->', i + 4);
      if (end < 0) noCommentEnd = true;
      else {
        kept = '';
        next = end + 3;
      }
    } else if (c === 60 && !noTagEnd && /[A-Za-z/!?]/.test(src[i + 1] ?? '')) {
      const end = tagEnd(src, i);
      if (end < 0) noTagEnd = true;
      else {
        const tag = src.slice(i, end);
        kept = AUTOLINK.test(tag) ? tag : '';
        next = end;
        parts = true;
      }
    }
    i = next;
    if (kept === '') continue;
    const room = MAX_TITLE_SOURCE - head.length;
    if (kept === SHORT_ADDRESS) {
      if (room + ADDRESS_ROOM < kept.length) return { head, cut: true };
      head += kept;
    } else if (room <= 0) {
      return { head: wholePairs(head), cut: true };
    } else if (kept.length <= room || !parts) {
      head += kept;
    } else {
      return { head: wholePairs(head + kept.slice(0, room)), cut: true };
    }
  }
  return { head, cut: false };
}

/** `s` without the first half of a surrogate pair at its end. */
function wholePairs(s: string): string {
  const last = s.charCodeAt(s.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? s.slice(0, -1) : s;
}

/**
 * A heading's source text as a title: without inline Markdown (via `@gitedit/markdown` when implemented). The
 * parser reads at most {@link MAX_TITLE_SOURCE} characters of a heading: a longer one is shortened first
 * ({@link shortenTitleSource}: addresses of links and images and HTML tags do not count), and its title ends in `…`
 * when text was left out. A cut can end inside markup (`**bold` without its end), which then shows as written. `''`
 * when those characters hold no text. `budget` counts the calls of the parser for one page: with none left, the
 * expressions of this file strip the markup.
 */
export function stripInline(src: string, budget: ParseBudget = { left: 1 }): string {
  if (src.length <= MAX_TITLE_SOURCE) return stripInlineOf(src, budget);
  const { head, cut } = shortenTitleSource(src);
  const title = stripInlineOf(head, budget);
  return cut && title !== '' ? `${title}…` : title;
}

function stripInlineOf(src: string, budget: ParseBudget): string {
  if (!/[*_`[\]<>\\&!~]/.test(src)) return collapse(src);
  if (mdTitleState !== 'missing' && budget.left > 0) {
    budget.left--;
    try {
      const t = mdExtractTitle(`# ${src}\n`, `${SENTINEL}.md`, 'h1-filename');
      mdTitleState = 'ok';
      if (t !== SENTINEL) return collapse(t);
    } catch (err) {
      if (isGitEditError(err, 'NOT_IMPLEMENTED')) mdTitleState = 'missing';
    }
  }
  return collapse(stripInlineLocal(src));
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß',
  ccedil: 'ç',
};

function stripInlineLocal(src: string): string {
  // Backslash escapes are protected first, so `\*` never becomes emphasis.
  let s = src.replace(/\\([!-/:-@[-`{-~])/g, (_, c: string) => `${c.charCodeAt(0)}`);
  s = s.replace(/`+([^`]*)`+/g, (_, code: string) => code.trim());
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1');
  s = s.replace(/<\/?[A-Za-z][^>]*>/g, '');
  s = s.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2');
  s = s.replace(/(~~)(?=\S)(.+?)(?<=\S)\1/g, '$2');
  s = s.replace(/(^|[^\w*])\*(?=\S)(.+?)(?<=\S)\*(?!\w)/g, '$1$2');
  s = s.replace(/(^|[^\w])_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1$2');
  s = s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+[0-9]*);/gi, (m, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? m;
  });
  return s.replace(/(\d+)/g, (_, code: string) => String.fromCharCode(Number(code)));
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}
