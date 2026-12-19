import type { Root } from 'mdast';
import { locateFrontMatter } from './fence';
import { closesFence, trimEndBlank } from './linescan';
import { parseTree } from './parse';
import { headingText } from './text';
import type { ParsedDocument, Range } from './types';
import { FRONT_MATTER_YAML, parseYamlValue } from './yaml';

/**
 * YAML front matter (FR-MD-03, FR-EDIT-13, FR-TREE-03; IMPLEMENTATION 3.8).
 *
 * - {@link scanFrontMatter}: the fast path for the tree, quick open and folder listings ("our own flat-key line
 *   scanner, with yaml.parse as fallback": no YAML parser for flat `key: scalar` blocks).
 * - {@link readFrontMatter}: scan + `yaml.parse` fallback → data.
 * - `parseFrontMatter` / `editFrontMatter` (`./frontmatter-edit`): entries with source ranges, byte-exact edits.
 * - {@link extractTitle} / {@link titleFromDocument}: page titles (front matter `title` → first H1 → file name).
 *
 * The block is recognized exactly like `parse()` does (micromark-extension-frontmatter): `---` at offset 0
 * (optionally followed by spaces/tabs) and a closing line `---` (optionally followed by spaces/tabs). A `...`
 * closing line is *not* accepted, so the tree and the Read view always agree on what is front matter.
 */

export type FrontMatterScalar = string | number | boolean | null;

export interface FrontMatterScan {
  readonly present: boolean;
  /** Whole block including both fences (without the line ending after the closing fence). */
  readonly range: Range | null;
  /** The YAML text between the fences. */
  readonly valueRange: Range | null;
  readonly raw: string;
  /** Flat values that could be read without a YAML parser (equal to `yaml.parse(raw)` for those keys). */
  readonly values: Readonly<Record<string, FrontMatterScalar | readonly string[]>>;
  /** Something the scanner does not handle (nested maps, block scalars, anchors, duplicates, …): use `yaml`. */
  readonly needsFullParse: boolean;
}

const NO_FRONT_MATTER: FrontMatterScan = Object.freeze({
  present: false,
  range: null,
  valueRange: null,
  raw: '',
  values: Object.freeze({}),
  needsFullParse: false,
});

// Every regular expression of this file is tried at one start only (it begins with `^`) or matches a fixed number
// of characters, and none has two neighbouring repeats that take the same characters, so each takes time that grows
// with the line, not with its square (R3-14). The trims at the end of a text are loops (`./linescan`).
// Here: a word, then groups of spaces and a word. A word never takes a space and a group needs both, so a line
// splits in one way only; without the colon the groups are given back one by one.
const KEY_RE = /^([A-Za-z_$][\w$.-]*(?: +[\w$.-]+)*)[ \t]*:(?:[ \t]+|$)/;

/**
 * Fast front matter scan (never throws). Only looks at a `---` block at offset 0 (after BOM removal). Flat
 * `key: scalar` lines are read directly (plain, single-quoted, double-quoted scalars; `[a, b]` flow sequences of
 * strings), typed like YAML 1.2's core schema. Anything else sets `needsFullParse`.
 */
export function scanFrontMatter(text: string): FrontMatterScan {
  const loc = locateFrontMatter(text);
  if (!loc) return NO_FRONT_MATTER;
  const raw = text.slice(loc.valueRange.from, loc.valueRange.to);
  const values: Record<string, FrontMatterScalar | readonly string[]> = Object.create(null) as Record<string, never>;
  let needsFullParse = false;
  const seen = new Set<string>();
  for (const line of raw.split('\n')) {
    if (/^[ \t]*$/.test(line) || /^[ \t]*#/.test(line)) continue;
    const m = KEY_RE.exec(line);
    if (!m) {
      needsFullParse = true;
      break;
    }
    const key = m[1]!;
    if (seen.has(key)) {
      needsFullParse = true; // yaml rejects duplicate keys
      break;
    }
    seen.add(key);
    const value = scanValue(line.slice(m[0].length));
    if (value === UNSUPPORTED) {
      needsFullParse = true;
      continue;
    }
    values[key] = value;
  }
  return { present: true, range: loc.range, valueRange: loc.valueRange, raw, values, needsFullParse };
}

const UNSUPPORTED = Symbol('unsupported');

function scanValue(rest: string): FrontMatterScalar | readonly string[] | typeof UNSUPPORTED {
  const s = trimEndBlank(rest); // a loop: `/[ \t]+$/` takes the square of a run of spaces inside the value
  if (s === '' || s.startsWith('#')) return null; // `key:` (a following indented line would have triggered full parse)
  const c = s[0]!;
  if (c === '"' || c === "'") {
    const q = c === '"' ? readDouble(s, 0) : readSingle(s, 0);
    if (!q || !afterScalarOk(s.slice(q.end))) return UNSUPPORTED;
    return q.value;
  }
  if (c === '[') return scanFlowSeq(s);
  if ('{&*!|>%@`?:-,]}'.includes(c)) {
    if (c === '-' && !/^-[ \t]|^-$/.test(s)) return plainScalar(s);
    if ((c === '?' || c === ':') && s.length > 1 && !/^[?:][ \t]/.test(s)) return plainScalar(s);
    return UNSUPPORTED;
  }
  return plainScalar(s);
}

function afterScalarOk(rest: string): boolean {
  return /^[ \t]*$/.test(rest) || /^[ \t]+#/.test(rest);
}

function plainScalar(s: string): FrontMatterScalar | typeof UNSUPPORTED {
  // A comment starts at ` #`.
  const hash = s.search(/[ \t]#/);
  const value = trimEndBlank(hash < 0 ? s : s.slice(0, hash)); // a loop, see `trimEndBlank`
  if (value === '') return null;
  // `a: b` inside a plain value is a nested mapping (an error in YAML); `key: x:` too.
  if (/:[ \t]/.test(value) || value.endsWith(':')) return UNSUPPORTED;
  return resolvePlain(value);
}

/** YAML 1.2 core schema resolution of a plain scalar (what `yaml` 2 does by default). */
export function resolvePlain(value: string): FrontMatterScalar {
  if (/^(?:~|null|Null|NULL)$/.test(value)) return null;
  if (/^(?:true|True|TRUE)$/.test(value)) return true;
  if (/^(?:false|False|FALSE)$/.test(value)) return false;
  if (/^[-+]?[0-9]+$/.test(value)) return Number(value);
  if (/^0o[0-7]+$/.test(value)) return parseInt(value.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/.test(value)) return parseInt(value.slice(2), 16);
  if (/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/.test(value)) return Number(value);
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(value)) return value.startsWith('-') ? -Infinity : Infinity;
  if (/^\.(?:nan|NaN|NAN)$/.test(value)) return NaN;
  return value;
}

const DOUBLE_ESCAPES: Record<string, string> = {
  '0': '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  '\t': '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\u0085',
  _: '\u00a0',
  L: '\u2028',
  P: '\u2029',
};

function readDouble(s: string, start: number): { value: string; end: number } | null {
  let out = '';
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '"') return { value: out, end: i + 1 };
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const e = s[++i];
    if (e === undefined) return null;
    if (e in DOUBLE_ESCAPES) {
      out += DOUBLE_ESCAPES[e];
      continue;
    }
    const len = e === 'x' ? 2 : e === 'u' ? 4 : e === 'U' ? 8 : 0;
    if (len === 0) return null;
    const hex = s.slice(i + 1, i + 1 + len);
    if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex)) return null;
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff) return null;
    out += String.fromCodePoint(cp);
    i += len;
  }
  return null; // unterminated (multi-line): full parse
}

function readSingle(s: string, start: number): { value: string; end: number } | null {
  let out = '';
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "'") {
      if (s[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      return { value: out, end: i + 1 };
    }
    out += ch;
  }
  return null;
}

/** `[a, "b", 'c']` of strings only (other item types or nesting → full parse). */
function scanFlowSeq(s: string): readonly string[] | typeof UNSUPPORTED {
  const items: string[] = [];
  let i = 1;
  const skip = (): void => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  skip();
  if (s[i] === ']') return afterScalarOk(s.slice(i + 1)) ? items : UNSUPPORTED;
  for (;;) {
    skip();
    const c = s[i];
    if (c === undefined) return UNSUPPORTED;
    let value: string;
    if (c === '"' || c === "'") {
      const q = c === '"' ? readDouble(s, i) : readSingle(s, i);
      if (!q) return UNSUPPORTED;
      value = q.value;
      i = q.end;
    } else {
      const m = /^[^,[\]{}#\n]*/.exec(s.slice(i))!;
      const plain = trimEndBlank(m[0]); // a loop, see `trimEndBlank`
      if (plain === '' || '&*!|>%@`?:-'.includes(plain[0]!) || /:[ \t]|:$/.test(plain)) {
        if (!(plain[0] === '-' && plain.length > 1 && plain[1] !== ' ')) return UNSUPPORTED;
      }
      const resolved = resolvePlain(plain);
      if (typeof resolved !== 'string') return UNSUPPORTED;
      value = resolved;
      i += m[0].length;
    }
    items.push(value);
    skip();
    if (s[i] === ',') {
      i++;
      skip();
      if (s[i] === ']') return UNSUPPORTED; // trailing comma: let yaml decide
      continue;
    }
    if (s[i] === ']') return afterScalarOk(s.slice(i + 1)) ? items : UNSUPPORTED;
    return UNSUPPORTED;
  }
}

/** Front matter data via the fast scan, falling back to `yaml.parse` when needed. Never throws. */
export function readFrontMatter(text: string): { present: boolean; range: Range | null; data: Readonly<Record<string, unknown>> | null; error?: string } {
  const scan = scanFrontMatter(text);
  if (!scan.present) return { present: false, range: null, data: null };
  if (!scan.needsFullParse) return { present: true, range: scan.range, data: scan.values };
  try {
    const parsed: unknown = scan.raw.trim() === '' ? null : parseYamlValue(scan.raw, {}, FRONT_MATTER_YAML);
    const data = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    return { present: true, range: scan.range, data };
  } catch (e) {
    return { present: true, range: scan.range, data: null, error: (e as Error).message ?? 'Invalid YAML' };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Titles (FR-TREE-03)

export type TitleSource = 'frontmatter-h1-filename' | 'h1-filename' | 'filename';

/** File name without directories and extension (`docs/Deploy guide.md` → `Deploy guide`). */
export function fileNameTitle(fileName: string): string {
  const base = fileName.slice(fileName.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function frontMatterTitle(data: Readonly<Record<string, unknown>> | null): string | null {
  const t = data?.['title'];
  if (typeof t === 'string' && t.trim() !== '') return t.trim();
  if (typeof t === 'number' && Number.isFinite(t)) return String(t);
  return null;
}

/** Title of a parsed document (exact): front matter `title` → first top-level H1 → file name. */
export function titleFromDocument(doc: ParsedDocument, fileName: string, titleSource: TitleSource = 'frontmatter-h1-filename'): string {
  if (titleSource === 'frontmatter-h1-filename') {
    const t = frontMatterTitle(doc.frontMatter?.data ?? null);
    if (t) return t;
  }
  if (titleSource !== 'filename') {
    const h1 = firstH1(doc.mdast);
    if (h1) return h1;
  }
  return fileNameTitle(fileName);
}

function firstH1(root: Root): string | null {
  for (const node of root.children) {
    if (node.type === 'heading' && node.depth === 1) {
      const t = headingText(node);
      if (t !== '') return t;
    }
  }
  return null;
}

const ATX_H1 = /^ {0,3}#(?:[ \t]|$)/;
const SETEXT_H1 = /^ {0,3}=+[ \t]*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Page title rule (FR-TREE-03) on raw text without a full parse: front matter `title` (fast scan, `yaml` fallback),
 * then the first top-level H1 (ATX or setext, inline markup stripped), then the file name without extension.
 * Candidate headings are found with a line scanner and confirmed by parsing only the text up to them, so the
 * result equals {@link titleFromDocument} on a full parse. `titleSource` from the repo config may drop sources.
 */
export function extractTitle(text: string, fileName: string, titleSource: TitleSource = 'frontmatter-h1-filename'): string {
  const fm = locateFrontMatter(text);
  if (titleSource === 'frontmatter-h1-filename' && fm) {
    const t = frontMatterTitle(readFrontMatter(text).data);
    if (t) return t;
  }
  if (titleSource !== 'filename') {
    const h1 = scanFirstH1(text, fm ? fm.range.to : 0);
    if (h1) return h1;
  }
  return fileNameTitle(fileName);
}

function scanFirstH1(text: string, from: number): string | null {
  let fence: { char: string; size: number } | null = null;
  let prevBlank = true;
  let candidates = 0;
  let skippedInFence = false;
  let pos = from;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(pos, end);
    if (fence) {
      // A loop: an expression with the fence's length in it was built for every line inside the fence.
      if (closesFence(line, fence.char, fence.size)) fence = null;
      else if (ATX_H1.test(line) || SETEXT_H1.test(line)) skippedInFence = true;
    } else {
      const f = FENCE_OPEN.exec(line);
      if (f && !(f[1]![0] === '`' && line.slice(f[0].length).includes('`'))) fence = { char: f[1]![0]!, size: f[1]!.length };
      else if (ATX_H1.test(line) || (!prevBlank && SETEXT_H1.test(line))) {
        // Confirm with a real parse of the prefix (the candidate may be inside a list, quote, HTML or code).
        const title = firstH1(parseTree(text.slice(0, end), true));
        if (title !== null) return title;
        if (++candidates >= 3) return firstH1(parseTree(text, true));
      }
    }
    prevBlank = line.trim() === '';
    if (nl < 0) break;
    pos = nl + 1;
  }
  // A fence may be a misread (a fence line inside HTML or a list), so an unclosed fence, or a heading-like line
  // skipped inside a fence, is decided with a full parse.
  return fence || skippedInFence ? firstH1(parseTree(text, true)) : null;
}
