import { isGitEditError } from '@gitedit/platform';
import { tryDecode } from '@gitedit/text';
import { extractTitle as mdExtractTitle, PARSER_VERSION, scanFrontMatter as mdScanFrontMatter } from '@gitedit/markdown';
import { parse as parseYaml } from 'yaml';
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
export const META_SCANNER_VERSION = 'meta-2';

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

/** Flat `key: scalar` lines. `complex` when a wanted key needs a YAML parser (block scalar, nested value, anchor). */
function scanFlat(raw: string, wanted: readonly string[]): { values: Record<string, FmValue>; complex: boolean } {
  const values: Record<string, FmValue> = {};
  let complex = false;
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^([A-Za-z0-9_][\w.-]*)[ \t]*:(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    if (!wanted.includes(key)) continue;
    const v = m[2] ?? '';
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
  const plain = v.replace(/[ \t]+#.*$/, '').trim();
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

function fullParse(raw: string): Record<string, FmValue> {
  try {
    const v = parseYaml(raw, { maxAliasCount: 50 }) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, FmValue>) : {};
  } catch {
    return {};
  }
}

// --- first H1 -------------------------------------------------------------------------------------------------

/**
 * First level-1 heading (ATX `# x` or setext `x\n===`), skipping fenced code and HTML comments. Inline markup is
 * stripped. Returns `null` when there is none.
 */
export function findH1(text: string, from = 0): string | null {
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
    const f = /^(`{3,}|~{3,})(.*)$/.exec(t);
    if (f && !(f[1]![0] === '`' && f[2]!.includes('`'))) {
      fence = { ch: f[1]![0]!, len: f[1]!.length };
      paragraph = [];
      continue;
    }
    if (t.startsWith('<!--')) {
      if (!t.includes('-->')) inComment = true;
      paragraph = [];
      continue;
    }
    if (t[0] === '#') {
      const m = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(t);
      if (m) {
        if (m[1]!.length === 1) {
          const content = (m[2] ?? '').replace(/(?:^|[ \t]+)#+$/, '').trim();
          const title = stripInline(content);
          if (title !== '') return title;
        }
        paragraph = [];
        continue;
      }
    }
    if (/^=+[ \t]*$/.test(t) && paragraph.length) {
      const title = stripInline(paragraph.join(' ').trim());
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

let mdTitleState: 'unknown' | 'ok' | 'missing' = 'unknown';
const SENTINEL = '\u0000';

/** Strips inline Markdown from a heading's source text (via `@gitedit/markdown` when implemented). */
export function stripInline(src: string): string {
  if (!/[*_`[\]<>\\&!~]/.test(src)) return collapse(src);
  if (mdTitleState !== 'missing') {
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
