import { Composer, Parser, isMap, isScalar, isSeq, stringify as stringifyYaml, type Document, type Node as YamlNode, type Pair } from 'yaml';
import type { TextEdit } from '@gitedit/text';
import { locateFrontMatter } from './fence';
import { resolvePlain } from './frontmatter';
import type { Range } from './types';
import { FRONT_MATTER_YAML, REPOSITORY_YAML, checkYamlDocument, firstYamlError, yamlDocumentValue } from './yaml';

/**
 * Front matter with source positions and byte-exact edits (FR-EDIT-13 properties panel, FR-TREE-03 title
 * renames; IMPLEMENTATION 3.4 "Front matter: yaml 2.9 CST API. Edits change only the affected lines").
 *
 * The yaml CST (parsed with `keepSourceTokens`) gives every key and value node's exact source range. An edit
 * splices only the value's characters (keeping the key, the spacing, the trailing comment and the quoting style
 * the author used) or, for added/removed keys, only those lines. Everything else is byte-identical; the result is
 * one {@link TextEdit} in canonical offsets that goes through the codec (CRLF and BOM are restored on save).
 */

export type FrontMatterValueStyle =
  | 'plain'
  | 'single-quoted'
  | 'double-quoted'
  | 'block-literal'
  | 'block-folded'
  | 'flow-seq'
  | 'flow-map'
  | 'block-seq'
  | 'block-map'
  | 'alias'
  | 'empty';

export interface FrontMatterEntry {
  readonly key: string;
  /** Source range of the key (absolute offsets into the document text). */
  readonly keyRange: Range;
  /** Source range of the value (without a trailing comment); `null` for `key:` without a value. */
  readonly valueRange: Range | null;
  /** The entry's lines: from the key's line start to after its last line's `\n` (or the end of the YAML). */
  readonly lineRange: Range;
  /** The parsed value (`undefined` when the YAML has errors). */
  readonly value: unknown;
  readonly style: FrontMatterValueStyle;
}

export interface FrontMatterDocument {
  /** Whole block including both fences. */
  readonly range: Range;
  /** The YAML text between the fences. */
  readonly valueRange: Range;
  readonly raw: string;
  /** What the YAML root is: edits are only possible for `empty` and `block-map`. */
  readonly rootKind: 'empty' | 'block-map' | 'other';
  /** Top-level keys in source order. */
  readonly entries: readonly FrontMatterEntry[];
  /** Parsed mapping, or `null` when empty, not a mapping, or invalid. */
  readonly data: Readonly<Record<string, unknown>> | null;
  readonly error?: { readonly message: string; readonly line: number };
}

/**
 * The first YAML document of `raw` with its source tokens. Read like every YAML text of a repository (`./yaml`,
 * R3-14): as plain YAML 1.2, the parser's own check for a key written twice off (it takes the square of the number
 * of keys), and {@link checkYamlDocument} makes it, and the check for too many aliases, in one walk.
 */
function composeDocument(raw: string): Document.Parsed | undefined {
  const tokens = [...new Parser().parse(raw)];
  const doc = [...new Composer({ keepSourceTokens: true, prettyErrors: false, ...REPOSITORY_YAML }).compose(tokens)][0] as Document.Parsed | undefined;
  return doc && checkYamlDocument(doc, FRONT_MATTER_YAML);
}

function styleOf(node: YamlNode | null | undefined): FrontMatterValueStyle {
  if (!node) return 'empty';
  if (isScalar(node)) {
    if (node.value === null && node.range && node.range[0] === node.range[1]) return 'empty';
    switch (node.type) {
      case 'QUOTE_SINGLE':
        return 'single-quoted';
      case 'QUOTE_DOUBLE':
        return 'double-quoted';
      case 'BLOCK_LITERAL':
        return 'block-literal';
      case 'BLOCK_FOLDED':
        return 'block-folded';
      default:
        return 'plain';
    }
  }
  if (isSeq(node)) return node.flow ? 'flow-seq' : 'block-seq';
  if (isMap(node)) return node.flow ? 'flow-map' : 'block-map';
  return 'alias';
}

const lineOf = (raw: string, offset: number): number => raw.slice(0, offset).split('\n').length;

/** Front matter with key order and source ranges, or `null` if the document has none. Never throws. */
export function parseFrontMatter(text: string): FrontMatterDocument | null {
  const loc = locateFrontMatter(text);
  if (!loc) return null;
  const base = loc.valueRange.from;
  const limit = loc.valueRange.to;
  const raw = text.slice(loc.valueRange.from, loc.valueRange.to);
  const entries: FrontMatterEntry[] = [];
  let data: Record<string, unknown> | null = null;
  let error: FrontMatterDocument['error'];
  let rootKind: FrontMatterDocument['rootKind'] = raw.trim() === '' ? 'empty' : 'other';
  if (rootKind === 'empty') return { range: loc.range, valueRange: loc.valueRange, raw, rootKind, entries, data };
  try {
    const doc = composeDocument(raw);
    // Only comments: an empty mapping for editing purposes.
    if (!doc || (doc.contents === null && doc.errors.length === 0))
      return { range: loc.range, valueRange: loc.valueRange, raw, rootKind: 'empty', entries, data };
    const first = firstYamlError(doc);
    if (first) {
      error = { message: first.message, line: lineOf(raw, first.pos[0]) };
    } else {
      // Not `doc.toJS()`: its guard against aliases that multiply walks the document for every alias (R3-14).
      const made = yamlDocumentValue(doc, {}, FRONT_MATTER_YAML);
      if (!made.ok) error = { message: made.problem.message, line: made.problem.pos ? lineOf(raw, made.problem.pos[0]) : 1 };
      else if (made.value !== null && typeof made.value === 'object' && !Array.isArray(made.value)) data = made.value as Record<string, unknown>;
    }
    const contents = doc.contents;
    if (isMap(contents) && !contents.flow) {
      rootKind = 'block-map';
      for (const pair of contents.items as Pair<YamlNode, YamlNode | null>[]) {
        const key = pair.key;
        if (!isScalar(key) || !key.range) continue;
        const value = pair.value;
        const style = styleOf(value);
        const keyRange = { from: base + key.range[0], to: base + key.range[1] };
        const valueRange = style !== 'empty' && value?.range ? { from: base + value.range[0], to: base + valueEnd(raw, value, style) } : null;
        let to = base + (value?.range ? value.range[2] : key.range[2]);
        if (to > base && text[to - 1] !== '\n') {
          const nl = text.indexOf('\n', to);
          to = nl < 0 || nl >= limit ? limit : nl + 1;
        }
        const name = String(key.value);
        entries.push({
          key: name,
          keyRange,
          valueRange,
          lineRange: { from: text.lastIndexOf('\n', keyRange.from - 1) + 1, to: Math.min(to, limit) },
          value: data ? data[name] : isScalar(value) ? value.value : undefined,
          style,
        });
      }
    }
  } catch (e) {
    error = { message: (e as Error).message || 'Invalid YAML', line: 1 };
  }
  const out = { range: loc.range, valueRange: loc.valueRange, raw, rootKind, entries, data };
  return error ? { ...out, error } : out;
}

/** End of a value's own characters: block styles end before their final line break, others at `range[1]`. */
function valueEnd(raw: string, value: YamlNode, style: FrontMatterValueStyle): number {
  let end = value.range![1];
  if (style === 'block-literal' || style === 'block-folded' || style === 'block-seq' || style === 'block-map') {
    while (end > value.range![0] && (raw[end - 1] === '\n' || raw[end - 1] === ' ')) end--;
  }
  return end;
}

export type FrontMatterValue = string | number | boolean | null | readonly (string | number | boolean | null)[];

export type FrontMatterEdit =
  /** Change or add a top-level key. New keys are appended after the last line of the YAML. */
  | { readonly op: 'set'; readonly key: string; readonly value: FrontMatterValue }
  /** Remove a top-level key (its own lines; comments on other lines stay). */
  | { readonly op: 'remove'; readonly key: string };

export interface FrontMatterEditResult {
  /** Zero or one edit against the input text, in canonical offsets. */
  readonly edits: readonly TextEdit[];
  /** The text after the edit. */
  readonly text: string;
}

/**
 * Applies one front matter edit; every byte outside the changed value (or the added/removed lines) stays
 * identical. `set` on a document without front matter creates the block at offset 0. Returns `null` when the
 * front matter cannot be edited safely: invalid YAML, or a root that is not a block mapping.
 */
export function editFrontMatter(text: string, edit: FrontMatterEdit): FrontMatterEditResult | null {
  const fm = parseFrontMatter(text);
  if (!fm) {
    if (edit.op === 'remove') return { edits: [], text };
    return result(text, { from: 0, to: 0, insert: `---\n${newPairSource(edit.key, edit.value)}\n---\n` });
  }
  if (fm.error || fm.rootKind === 'other') return null;
  const entry = fm.entries.find((e) => e.key === edit.key);
  if (edit.op === 'remove') {
    if (!entry) return { edits: [], text };
    let { from, to } = entry.lineRange;
    if (to === fm.valueRange.to) {
      // The last line of the YAML has no line ending of its own: take the one before it, or the one after it
      // (the closing fence's) when the entry is the only line.
      if (from > fm.valueRange.from) from -= 1;
      else if (text[to] === '\n') to += 1;
    }
    return result(text, { from, to, insert: '' });
  }
  if (!entry) {
    const line = newPairSource(edit.key, edit.value);
    if (fm.valueRange.from === fm.valueRange.to) return result(text, { from: fm.valueRange.from, to: fm.valueRange.from, insert: `${line}\n` });
    const at = fm.valueRange.to;
    // Keep a trailing blank line or comment block above the closing fence where it is: append after the last entry.
    const last = fm.entries[fm.entries.length - 1];
    if (last && last.lineRange.to < at && text[last.lineRange.to - 1] === '\n')
      return result(text, { from: last.lineRange.to, to: last.lineRange.to, insert: `${line}\n` });
    return result(text, { from: at, to: at, insert: `\n${line}` });
  }
  const inline = inlineValueSource(edit.value, entry.style);
  if (inline !== null && SPLICEABLE.has(entry.style)) {
    if (entry.valueRange) return result(text, { from: entry.valueRange.from, to: entry.valueRange.to, insert: inline });
    // `key:` → `key: value` (after the colon, before any comment).
    const colon = text.indexOf(':', entry.keyRange.to);
    return result(text, { from: colon + 1, to: colon + 1, insert: ` ${inline}` });
  }
  // Block styles (or a value that needs one): rewrite this entry's lines only, keeping the key as written.
  const keySource = text.slice(entry.keyRange.from, entry.keyRange.to);
  const indent = text.slice(entry.lineRange.from, entry.keyRange.from);
  const itemIndent = blockItemIndent(text, entry);
  const block = blockPairSource(keySource, edit.value, itemIndent, inline);
  const endsWithNl = text[entry.lineRange.to - 1] === '\n';
  return result(text, { from: entry.lineRange.from, to: entry.lineRange.to, insert: indent + block + (endsWithNl ? '\n' : '') });
}

const SPLICEABLE = new Set<FrontMatterValueStyle>(['plain', 'single-quoted', 'double-quoted', 'flow-seq', 'flow-map', 'alias', 'empty']);

function result(text: string, edit: TextEdit): FrontMatterEditResult {
  if (text.slice(edit.from, edit.to) === edit.insert) return { edits: [], text };
  return { edits: [edit], text: text.slice(0, edit.from) + edit.insert + text.slice(edit.to) };
}

/** Indentation of a block sequence's items (`seq:\n- a` → `''`, `seq:\n  - a` → `'  '`). */
function blockItemIndent(text: string, entry: FrontMatterEntry): string {
  if (entry.style !== 'block-seq' || !entry.valueRange) return '  ';
  const lineStart = text.lastIndexOf('\n', entry.valueRange.from - 1) + 1;
  return text.slice(lineStart, entry.valueRange.from);
}

/** One-line source of a value in the author's quoting style, or `null` when it needs block syntax. */
function inlineValueSource(value: FrontMatterValue, style: FrontMatterValueStyle): string | null {
  if (Array.isArray(value)) {
    const items = (value as readonly (string | number | boolean | null)[]).map((v) => scalarSource(v, 'plain', true));
    return items.some((i) => i === null) ? null : `[${items.join(', ')}]`;
  }
  return scalarSource(value as string | number | boolean | null, style === 'single-quoted' ? 'single' : style === 'double-quoted' ? 'double' : 'plain', false);
}

function blockPairSource(keySource: string, value: FrontMatterValue, itemIndent: string, inline: string | null): string {
  if (Array.isArray(value)) {
    const items = (value as readonly (string | number | boolean | null)[]).map((v) => scalarSource(v, 'plain', false) ?? JSON.stringify(v));
    if (items.length === 0) return `${keySource}: []`;
    return `${keySource}:\n${items.map((i) => `${itemIndent}- ${i}`).join('\n')}`;
  }
  if (inline !== null) return `${keySource}: ${inline}`;
  // Multi-line string: a literal block scalar.
  const s = String(value);
  const chomp = s.endsWith('\n') ? (s.endsWith('\n\n') ? '+' : '') : '-';
  const body = (chomp === '' || chomp === '+' ? s.replace(/\n$/, '') : s)
    .split('\n')
    .map((l) => (l === '' ? '' : `  ${l}`))
    .join('\n');
  return `${keySource}: |${chomp}\n${body}`;
}

/** Scalar source in the preferred quoting, or `null` if a plain/quoted single line cannot express it. */
function scalarSource(value: string | number | boolean | null, prefer: 'plain' | 'single' | 'double', inFlow: boolean): string | null {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : Number.isNaN(value) ? '.nan' : value > 0 ? '.inf' : '-.inf';
  if (/[\n\r]/.test(value)) return prefer === 'double' || inFlow ? doubleQuoted(value) : null;
  if (prefer === 'double') return doubleQuoted(value);
  if (prefer === 'single' && !hasControl(value)) return `'${value.replace(/'/g, "''")}'`;
  if (plainSafe(value, inFlow)) return value;
  return value.includes("'") || value.includes('\\') || hasControl(value) ? doubleQuoted(value) : `'${value}'`;
}

/** C0 controls and DEL; with `yamlBreaks` also NEL, LS, PS and BOM (characters a plain YAML scalar cannot hold). */
function hasControl(value: string, yamlBreaks = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
    if (yamlBreaks && (c === 0x85 || c === 0x2028 || c === 0x2029 || c === 0xfeff)) return true;
  }
  return false;
}

function doubleQuoted(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '"' || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** `value` written plain reads back as the same string (YAML 1.2 core schema, block or flow context). */
export function plainSafe(value: string, inFlow: boolean): boolean {
  if (value === '' || value !== value.trim()) return false;
  if (typeof resolvePlain(value) !== 'string') return false;
  if (/^[?:-]/.test(value) && !/^[?:-][^\s,[\]{}]/.test(value)) return false;
  if (/^[,[\]{}#&*!|>'"%@`]/.test(value)) return false;
  if (/:\s|:$|\s#|\t/.test(value)) return false;
  if (hasControl(value, true)) return false;
  if (inFlow && /[,[\]{}]/.test(value)) return false;
  return true;
}

/** Source of a new `key: value` entry at indentation 0. */
function newPairSource(key: string, value: FrontMatterValue): string {
  const k = plainSafe(key, false) ? key : doubleQuoted(key);
  const inline = inlineValueSource(value, 'plain');
  if (inline !== null) return `${k}: ${inline}`;
  return stringifyYaml({ [key]: value }, { lineWidth: 0 }).replace(/\n$/, '');
}
