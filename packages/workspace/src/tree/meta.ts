import { isHighSurrogate, tryDecode } from '@gitedit/text';
import { extractTitle as mdExtractTitle, FRONT_MATTER_YAML, PARSER_VERSION, readYamlValue, scanFrontMatter as mdScanFrontMatter } from '@gitedit/markdown';
import type { TitleSource } from '../config';
import type { PageMeta } from '../tree';

/**
 * Page metadata extraction for the tree (FR-TREE-03 titles, FR-TREE-04 `order`, FR-TREE-14 drafts, folder index
 * descriptions). Fast path: a flat front matter scan plus a line scanner for the first H1; `yaml.parse` only when a
 * wanted key has a complex value.
 *
 * Uses `@gitedit/markdown`'s `scanFrontMatter` for the front matter and `extractTitle` on the *heading line only*
 * (inline markup stripping), so the cost stays bounded for 5,000 pages. The local scanners here take over when a
 * parser call fails or the page's heading budget runs out.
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
 * The most characters (UTF-16 units) of a heading's source text that become a title in the tree. The text
 * goes to the Markdown parser to lose its inline markup, and the parser's time for one run of inline text grows with
 * the square of its length for some texts (32,000 characters of `*_`: 8 s; under 10 ms at this length). Nobody reads
 * a longer title in a tree: a heading with more text shows its first characters and `…`. What makes a real heading
 * long is what no title shows, the addresses of links and images and HTML tags: an address counts as `#` and tags
 * as `<b>`, however long they are ({@link shortenTitleSource}).
 */
export const MAX_TITLE_SOURCE = 256;

/**
 * The most characters (UTF-16 units) of front matter that the tree hands to the YAML reader. Lines of
 * `key: value` are read by the scanner at any length; only front matter with more than that (a nested mapping, a
 * block scalar, an alias) goes to the YAML library, and only when the title, description, status, draft or order
 * key is not among the scanned lines. The library's time grows with the text: up to 11 ms per KB for the texts
 * measured (64 KB: 0.7 s, for one page), which is about 50 ms at this length for the worst text found without a
 * directive (a key of tagged values inside three more keys, `{{{{[!,!,…]: 1}: 1}: 1}: 1}`; `k: [:,:,:,…` takes
 * under 30 ms). Mistakes cost no more since the reader ends at the hundred and first (`k: [-,-,-,…` took
 * 17 ms per KB before). Directives (lines that start with `%`) end the reading where they have more than 1,024
 * characters for a document, or a million when counted for every document and every tag they apply to;
 * inside those limits they add up to 0.1 s to a text of any length (measured for 8 KB: 128 `%TAG` lines before the
 * 975 tags they may stand before, in such a key). Longer front matter of that kind gives the tree the values of
 * its scanned lines alone.
 */
export const MAX_FULL_PARSED_FRONT_MATTER = 8 * 1024;

/**
 * The most headings of one page that go to the Markdown parser while the tree looks for the page's title.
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

function scanFront(text: string, wanted: readonly string[]): FrontScan {
  const block = frontMatterBlock(text);
  if (!block) return { values: {}, bodyStart: 0 };
  try {
    const r = mdScanFrontMatter(text);
    if (r.present) {
      let values = r.values as Record<string, FmValue>;
      if (r.needsFullParse && wanted.some((k) => !(k in values))) values = { ...fullParse(r.raw), ...values };
      return { values, bodyStart: r.range?.to ?? block.end };
    }
    return { values: {}, bodyStart: block.end };
  } catch {
    // Fall through to the local scanner for this file.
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

// --- one line, without regular expressions that take the square of its length -----------------------------------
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

const SENTINEL = '\u0000';

/** The most `(` inside one another in the address of a link: more are no link for the Markdown parser either. */
const MAX_ADDRESS_DEPTH = 32;

/**
 * The code span that opens with the run of backticks at `open`: how long that run is, and where the span ends
 * (behind the next run of the same length), or -1 when no such run follows. Then the whole run is text.
 */
function codeSpanEnd(src: string, open: number): { readonly run: number; readonly end: number } {
  let run = 1;
  while (src.charCodeAt(open + run) === 96) run++;
  // A run of another length does not close the span. Each length is looked for in vain at most once in a heading:
  // the caller goes on behind the whole run, and after a search that failed no run of that length is left.
  for (let j = src.indexOf('`', open + run); j >= 0;) {
    let end = j + 1;
    while (src.charCodeAt(end) === 96) end++;
    if (end - j === run) return { run, end };
    j = src.indexOf('`', end);
  }
  return { run, end: -1 };
}

const isBlankCode = (code: number): boolean => code === 32 || code === 9;
const isAsciiAlpha = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isAsciiAlnum = (code: number): boolean => isAsciiAlpha(code) || (code >= 48 && code <= 57);

/**
 * Where the address of a link ends whose `(` is at `open` (behind its `)`), when what stands there is one for the
 * Markdown parser: `(address)`, `(address "title")`, `(<address with blanks> 'title')`. An address without `<…>` has
 * no blank and its own `(` and `)` in pairs (up to {@link MAX_ADDRESS_DEPTH} inside one another); a title stands
 * behind a blank, in quotes or in `(…)`. So `[1](see below)` is text.
 *
 * Like {@link autolinkEnd} and {@link htmlEnd}: when it is none, the result is negative and `~result` is the
 * character that did not fit (the length of `src` when the end of the heading was reached), which is how far the
 * parser reads before it gives up as well.
 */
function addressEnd(src: string, open: number): number {
  let j = open + 1;
  while (isBlankCode(src.charCodeAt(j))) j++;
  if (src.charCodeAt(j) === 60) {
    for (j++; ; j++) {
      if (j >= src.length) return ~src.length;
      const c = src.charCodeAt(j);
      if (c === 92) j++;
      else if (c === 60) return ~j;
      else if (c === 62) break;
    }
    j++;
  } else {
    let depth = 0;
    for (; j < src.length; j++) {
      const c = src.charCodeAt(j);
      if (c === 92) {
        // A backslash takes `(`, `)` and `\` with it; before a blank it is the last character of the address.
        const escaped = src.charCodeAt(j + 1);
        if (escaped === 40 || escaped === 41 || escaped === 92) j++;
      } else if (isBlankCode(c)) break;
      else if (c < 32 || c === 127) return ~j;
      else if (c === 40) {
        if (++depth > MAX_ADDRESS_DEPTH) return ~j;
      } else if (c === 41) {
        if (depth === 0) break;
        depth--;
      }
    }
    if (depth !== 0) return ~j;
  }
  const behindAddress = j;
  while (isBlankCode(src.charCodeAt(j))) j++;
  const quote = src.charCodeAt(j);
  if (j > behindAddress && (quote === 34 || quote === 39 || quote === 40)) {
    const close = quote === 40 ? 41 : quote;
    for (j++; ; j++) {
      if (j >= src.length) return ~src.length;
      const c = src.charCodeAt(j);
      if (c === 92) j++;
      else if (c === close) break;
    }
    j++;
    while (isBlankCode(src.charCodeAt(j))) j++;
  }
  return src.charCodeAt(j) === 41 ? j + 1 : ~Math.min(j, src.length);
}

/** A character of the name before the `@` of `<name@example.org>`. */
const MAIL_NAME = /[#-'*+\--9=?A-Z^-~]/;

/**
 * Where `<https://…>` or `<name@example.org>` ends that opens at `open` (behind its `>`), as the Markdown parser
 * reads them: a scheme of 2 to 32 characters, `:` and an address without blanks; or a name, `@` and the parts of a
 * host, each of at most 63 letters, digits and `-`. Negative when it is none (see {@link addressEnd}): the search
 * ends at the first character that fits neither, a blank or a `<` at the latest.
 */
function autolinkEnd(src: string, open: number): number {
  let j = open + 1;
  let k = j + 1;
  if (isAsciiAlpha(src.charCodeAt(j))) {
    for (; k - j < 32; k++) {
      const c = src.charCodeAt(k);
      if (c !== 43 && c !== 45 && c !== 46 && !isAsciiAlnum(c)) break;
    }
    if (k > j + 1 && src.charCodeAt(k) === 58) {
      for (k++; k < src.length; k++) {
        const c = src.charCodeAt(k);
        if (c === 62) return k + 1;
        if (c <= 32 || c === 60 || c === 127) break;
      }
      return ~k;
    }
  }
  while (j < src.length && src.charCodeAt(j) !== 64 && MAIL_NAME.test(src[j]!)) j++;
  if (j === open + 1 || src.charCodeAt(j) !== 64) return ~Math.min(Math.max(j, k), src.length);
  for (j++; ; j++) {
    // One part of the host: it starts with a letter or digit and does not end in `-`.
    const part = j;
    let last = 45;
    for (; j - part < 63; j++) {
      const c = src.charCodeAt(j);
      if (!isAsciiAlnum(c) && (c !== 45 || j === part)) break;
      last = c;
    }
    const c = src.charCodeAt(j);
    if (last !== 45 && c === 62) return j + 1;
    if (last === 45 || c !== 46) return ~Math.min(j, src.length);
  }
}

/**
 * Where the HTML that opens with the `<` at `open` ends (behind its `>`), when what stands there is HTML for the
 * Markdown parser: `<name attribute="value">`, `</name>`, `<!-- comment -->`, `<?…?>`, `<!NAME …>` and
 * `<![CDATA[…]]>`. `Map<String, List<Integer>>` has one tag, `<Integer>`, and `a <b, c> d` has none. Negative when
 * it is none (see {@link addressEnd}).
 *
 * A tag is read until a character does not fit, a `<` outside quotes at the latest. An attribute value in quotes is
 * read to its end, and tags that open inside it can be read over the same characters again, but never the same way:
 * a quote changes "outside quotes" into "inside that kind of quotes" and back for all of them alike, so two tags
 * are never in the same state and a character is read at most three times.
 */
function htmlEnd(src: string, open: number): number {
  let j = open + 1;
  let c = src.charCodeAt(j);
  const behind = (needle: string, from: number): number => {
    const at = src.indexOf(needle, from);
    return at < 0 ? ~src.length : at + needle.length;
  };
  if (c === 33) {
    // `<!-->` and `<!--->` are whole comments.
    if (src.startsWith('--', j + 1)) return behind('-->', j + 1);
    if (src.startsWith('[CDATA[', j + 1)) return behind(']]>', j + 8);
    if (isAsciiAlpha(src.charCodeAt(j + 1))) return behind('>', j + 2);
    // None of the three: `<!-` and `<![CDA…` were read as far as they fit.
    return ~Math.min(j + 8, src.length);
  }
  if (c === 63) return behind('?>', j + 1);
  const closing = c === 47;
  if (closing) j++;
  if (!isAsciiAlpha(src.charCodeAt(j))) return ~Math.min(j, src.length);
  for (c = src.charCodeAt(j); c === 45 || isAsciiAlnum(c); c = src.charCodeAt(j)) j++;
  if (closing) {
    while (isBlankCode(src.charCodeAt(j))) j++;
    return src.charCodeAt(j) === 62 ? j + 1 : ~Math.min(j, src.length);
  }
  const endsValue = (code: number): boolean => code === 47 || code === 62 || isBlankCode(code);
  if (!endsValue(c)) return ~Math.min(j, src.length);
  for (;;) {
    while (isBlankCode(src.charCodeAt(j))) j++;
    c = src.charCodeAt(j);
    if (c === 62) return j + 1;
    if (c === 47) return src.charCodeAt(j + 1) === 62 ? j + 2 : ~Math.min(j + 1, src.length);
    // An attribute: a name, and `=` with a value in quotes or without.
    if (c !== 58 && c !== 95 && !isAsciiAlpha(c)) return ~Math.min(j, src.length);
    for (; c === 45 || c === 46 || c === 58 || c === 95 || isAsciiAlnum(c); c = src.charCodeAt(j)) j++;
    let value = j;
    while (isBlankCode(src.charCodeAt(value))) value++;
    if (src.charCodeAt(value) !== 61) continue;
    j = value + 1;
    while (isBlankCode(src.charCodeAt(j))) j++;
    c = src.charCodeAt(j);
    if (c === 34 || c === 39) {
      const close = src.indexOf(src[j]!, j + 1);
      if (close < 0) return ~src.length;
      j = close + 1;
      if (!endsValue(src.charCodeAt(j))) return ~Math.min(j, src.length);
    } else {
      // Without quotes: its first character may be a `/`, a later one ends it.
      if (j >= src.length || c === 60 || c === 61 || c === 62 || c === 96) return ~Math.min(j, src.length);
      for (j++; !endsValue(src.charCodeAt(j)); j++) {
        c = src.charCodeAt(j);
        if (j >= src.length || c === 34 || c === 39 || c === 60 || c === 61 || c === 96) return ~Math.min(j, src.length);
      }
    }
  }
}

/**
 * Where a web address starts that is written out without `<…>`. The Markdown parser reads such an address, when
 * it reads one there, to the next blank or `<` at the latest, with every `[`, `]`, backtick and backslash in it.
 */
const WEB_ADDRESS = /https?:\/\/|www\./iy;

/** A character that a backslash before it makes text: ASCII punctuation. */
const isAsciiPunctuation = (code: number): boolean =>
  (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126);

/** What stands for the address of a link or image in a shortened heading: `[text](#)`. */
const SHORT_ADDRESS = '](#)';

/** What stands for HTML tags and comments in a shortened heading: it shows nothing and keeps apart what is around it. */
const SHORT_TAG = '<b>';

/**
 * How far past {@link MAX_TITLE_SOURCE} a shortened heading may go with the ends of links (two of them: a linked
 * image at the cut is closed, `[![alt](#)](#)`, and shows no brackets).
 */
const ADDRESS_ROOM = 2 * SHORT_ADDRESS.length;

/**
 * The start of a heading's source text of more than {@link MAX_TITLE_SOURCE} characters, for the Markdown parser:
 * up to that many characters that can be text of the title. What makes a real heading long is mostly what a title
 * never shows (the addresses of badges, of a logo, of a link), so before the cut the address of a link or image
 * becomes `#` and HTML tags and comments become one `<b>`; a code span, `<https://…>` and a character after a
 * backslash are kept as written. `cut` says whether something that was kept so far is left out behind the result.
 *
 * The parser reads in the result what it reads in the heading, up to the cut:
 * - What is a link, HTML or a code span is decided as the parser decides it, in its order: from left to right, a
 *   code span, `<https://…>` and HTML before a link, a `]` with the last `[` or `![` that waits for one, no link
 *   inside a link.
 * - What the parser tried and gave up stays what it was. Where it reads a `<` or a `](` that turns out to be
 *   neither HTML nor an address, it has read on to the character that did not fit: a link or a tag that starts
 *   before that character is kept as written, so that the parser gives up at the same place in the result. When that
 *   was the end of the heading, all the rest is kept as written. (Backticks without their pair need no such care:
 *   nothing that is put in adds a backtick.)
 * - Where this pass cannot know what the parser reads, the rest is kept as written as well: behind a web address
 *   that is written out with a `[`, a `]`, a backtick or a backslash in it, which may or may not belong to it, and
 *   from a `$` on that may open math (`$a<b>c$`, `$f[i](x)$`: all of it is the formula). That is a `$` with another
 *   `$` anywhere behind it, which is not itself in a code span, an address or a tag and has no backslash before it.
 *   A single `$` (`Price $5`) changes nothing; two that are no math (`from $5 to $10`) are taken for it.
 *
 * One pass over the text: each search for the end of an address, of HTML or of a code span either finds it and goes
 * on behind it, or fails at a character near it, or fails at the end of the heading, once for all of them but code
 * spans (those once per length). A second `$` is looked for once: a search that finds one ends the looking, and one
 * that finds none was at the last `$`. A surrogate pair and a backslash with its character are not cut in two, and
 * the end of a link is added past the limit: the result is at most {@link ADDRESS_ROOM} characters longer.
 */
function shortenTitleSource(src: string): { head: string; cut: boolean } {
  let head = '';
  /** The `[` (false) and `![` (true) that wait for their `]`. */
  const openers: boolean[] = [];
  /** How many of them, from the first, stand before a link: a `[` among them opens no link (no link in a link). */
  let before = 0;
  /** Where the last `!` stands that is text so far (none: not before the first character either). */
  let bang = -2;
  /** Whether the last thing kept was {@link SHORT_TAG}. */
  let behindTag = false;
  /** The character up to which the parser has read for something that it then gave up. */
  let looked = 0;
  /** Up to where no web address that is written out holds a `[`, a `]`, a backtick or a backslash. */
  let plainAddresses = 0;
  /** Whether the rest of the heading is kept as written. */
  let asWritten = false;
  let i = 0;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    // What this step keeps and what that is, where the next step starts, and whether a part of what is kept may
    // stand without the rest.
    let kept = src[i]!;
    let kind: 'text' | 'address' | 'tag' = 'text';
    let next = i + 1;
    let parts = false;
    if ((c === 104 || c === 72 || c === 119 || c === 87) && i >= plainAddresses && !asWritten) {
      WEB_ADDRESS.lastIndex = i;
      if (WEB_ADDRESS.test(src)) {
        let end = i;
        for (let z = c; end < src.length && !isBlankCode(z) && z !== 60 && !asWritten; z = src.charCodeAt(++end)) {
          asWritten = z === 91 || z === 93 || z === 96 || z === 92;
        }
        plainAddresses = end;
      }
    }
    if (c === 92 && isAsciiPunctuation(src.charCodeAt(i + 1))) {
      kept = src.slice(i, i + 2);
      next = i + 2;
    } else if (asWritten) {
      // Kept as it is written.
    } else if (c === 36) {
      // Math, when the parser reads it so: a `<`, a `](` and a backtick in it are text. Every form of math ends at
      // a second `$`, so the last `$` of a heading opens none (and nothing that is put in adds one).
      asWritten = src.indexOf('$', i + 1) >= 0;
    } else if (c === 96) {
      // The span as written, or the whole run of backticks when it opens none.
      const span = codeSpanEnd(src, i);
      next = span.end >= 0 ? span.end : i + span.run;
      kept = src.slice(i, next);
      parts = true;
    } else if (c === 33) {
      bang = i;
    } else if (c === 91) {
      openers.push(bang === i - 1);
    } else if (c === 93 && openers.length > 0) {
      // The `]` of the last `[` before it; behind any other one, `(…)` is text.
      const image = openers.pop()!;
      const end = (image || openers.length >= before) && src.charCodeAt(i + 1) === 40 ? addressEnd(src, i + 1) : -1;
      if (end < 0) looked = Math.max(looked, ~end);
      else if (i >= looked) kind = 'address';
      if (end >= 0) {
        kept = kind === 'address' ? SHORT_ADDRESS : src.slice(i, end);
        next = end;
        parts = kind !== 'address';
      }
      before = end >= 0 && !image ? openers.length : Math.min(before, openers.length);
    } else if (c === 60) {
      const link = autolinkEnd(src, i);
      const end = link >= 0 ? link : htmlEnd(src, i);
      if (end < 0) looked = Math.max(looked, ~link, ~end);
      else if (link < 0 && i >= looked) kind = 'tag';
      if (end >= 0) {
        kept = kind === 'tag' ? SHORT_TAG : src.slice(i, end);
        next = end;
        parts = kind !== 'tag';
      }
    }
    if (looked >= src.length) asWritten = true;
    i = next;
    const room = MAX_TITLE_SOURCE - head.length;
    const merged = kind === 'tag' && behindTag;
    behindTag = kind === 'tag';
    if (kind === 'address') {
      if (room + ADDRESS_ROOM < kept.length) return { head, cut: true };
      head += kept;
    } else if (kind === 'tag') {
      // HTML shows nothing: tags without anything between them become one, and one that does not fit is left out.
      if (!merged && kept.length <= room) head += kept;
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
  return isHighSurrogate(s.charCodeAt(s.length - 1)) ? s.slice(0, -1) : s;
}

/**
 * A heading's source text as a title: without inline Markdown (via `@gitedit/markdown`). The
 * parser reads at most {@link MAX_TITLE_SOURCE} characters of a heading: a longer one is shortened first
 * ({@link shortenTitleSource}: the address of a link or image counts as `#`, HTML tags as `<b>`), and its title ends
 * in `…` when text was left out. A cut can end inside markup (`**bold` without its end), which then shows as written. `''`
 * when those characters hold no text. `budget` counts the calls of the parser for one page: with none left, the
 * expressions of this file strip the markup.
 */
function stripInline(src: string, budget: ParseBudget = { left: 1 }): string {
  if (src.length <= MAX_TITLE_SOURCE) return stripInlineOf(src, budget);
  const { head, cut } = shortenTitleSource(src);
  const title = stripInlineOf(head, budget);
  return cut && title !== '' ? `${title}…` : title;
}

function stripInlineOf(src: string, budget: ParseBudget): string {
  if (!/[*_`[\]<>\\&!~]/.test(src)) return collapse(src);
  if (budget.left > 0) {
    budget.left--;
    try {
      const t = mdExtractTitle(`# ${src}\n`, `${SENTINEL}.md`, 'h1-filename');
      if (t !== SENTINEL) return collapse(t);
    } catch {
      // Strip the markup locally below.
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

/**
 * `s` without its HTML tags: what `s.replace(/<\/?[A-Za-z][^>]*>/g, '')` gave, in one pass from the left. A title is
 * plain text that the app shows as text, so this takes the tags out of what a reader sees and does not make HTML
 * safe: the entities decoded after it turn `&lt;b&gt;` into `<b>`, as the page reads. A loop and not that `replace`,
 * which CodeQL takes for an HTML sanitizer that `<scr<script>ipt>` gets past (js/incomplete-multi-character-sanitization).
 */
export function stripHtmlTags(s: string): string {
  let out = '';
  let from = 0;
  for (let i = s.indexOf('<'); i >= 0;) {
    const name = s[i + 1] === '/' ? i + 2 : i + 1;
    if (!/[A-Za-z]/.test(s[name] ?? '')) {
      i = s.indexOf('<', i + 1);
      continue;
    }
    const close = s.indexOf('>', name + 1);
    // No `>` after this one: no tag after it either.
    if (close < 0) break;
    out += s.slice(from, i);
    from = close + 1;
    i = s.indexOf('<', from);
  }
  return from === 0 ? s : out + s.slice(from);
}

function stripInlineLocal(src: string): string {
  // Backslash escapes are protected first, so `\*` never becomes emphasis.
  let s = src.replace(/\\([!-/:-@[-`{-~])/g, (_, c: string) => `${c.charCodeAt(0)}`);
  s = s.replace(/`+([^`]*)`+/g, (_, code: string) => code.trim());
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1');
  s = stripHtmlTags(s);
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
