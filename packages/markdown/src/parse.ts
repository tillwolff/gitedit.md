import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Root, RootContent } from 'mdast';
import { detectAlert } from './alerts';
import { PARSER_VERSION, fragmentExtensions, markdownExtensions } from './extensions';
import { locateFrontMatter } from './fence';
import { normalizePositions } from './normalize';
import { detectRawSyntax, resolveRawSyntaxDetectors } from './rawsyntax';
import type { BlockEntry, BlockKind, FrontMatter, ParseDiagnostic, ParseOptions, ParsedDocument, Range, RawRange } from './types';
import { FRONT_MATTER_YAML, parseYamlValue } from './yaml';

/**
 * Parses canonical text (LF, no BOM) into mdast plus a top-level block index and the front matter.
 *
 * - Positions: every mdast node has `position.start.offset` / `.end.offset` as UTF-16 offsets into `text`;
 *   position quirks are normalized (`normalizePositions`): no position-less nodes, no overlapping siblings.
 * - Math follows GitHub's rules (`micromark-extension-github-math`); links, images and definitions carry exact
 *   syntax sub-ranges in `data.syntax` (see `buildSourceMap`).
 * - Raw-syntax detectors (Q-10) run per `options.rawSyntax` (default all) into `doc.raw`; block kinds stay the
 *   CommonMark kinds, fully covered blocks get `rawDetector`.
 * - Performance target: 1,000-line page well under 60 ms (runs in the markdown worker, cached by blob OID).
 * - Never throws for any string input (fuzzed, CommonMark spec corpus); YAML errors become `frontMatter.error`
 *   plus a diagnostic.
 */
export function parse(text: string, options: ParseOptions = {}): ParsedDocument {
  const mdast = parseTree(text, true);
  const diagnostics: ParseDiagnostic[] = [];
  let frontMatter: FrontMatter | null = null;
  const blocks: BlockEntry[] = [];
  mdast.children.forEach((node, index) => {
    const range = rangeOf(node);
    if (!range) return;
    if (node.type === 'yaml') {
      frontMatter = buildFrontMatter(text, node.value, range, diagnostics);
      blocks.push({ id: `b${index}`, kind: 'frontmatter', range, node });
      return;
    }
    blocks.push(classify(node, `b${index}`, range, text));
  });
  const doc: ParsedDocument = { text, mdast, frontMatter, blocks, diagnostics, parserVersion: PARSER_VERSION };
  return withRawSyntax(doc, options);
}

/** Runs the selected raw-syntax detectors and annotates fully covered blocks (`rawDetector`). */
export function withRawSyntax(doc: ParsedDocument, options: ParseOptions): ParsedDocument {
  const selected = options.rawSyntax ?? 'all';
  if (selected === 'none') return doc;
  const raw = detectRawSyntax(doc, resolveRawSyntaxDetectors(selected));
  return { ...doc, blocks: annotateRawBlocks(doc.blocks, raw), raw };
}

function annotateRawBlocks(blocks: readonly BlockEntry[], raw: readonly RawRange[]): readonly BlockEntry[] {
  // Blocks reused by an incremental reparse may still carry an annotation from a raw range that is gone now.
  if (raw.length === 0 && !blocks.some((b) => b.rawDetector !== undefined)) return blocks;
  let changed = false;
  let r = 0;
  const out = blocks.map((b) => {
    while (r < raw.length && raw[r]!.range.to <= b.range.from) r++;
    const hit = raw[r];
    const covered = hit && hit.scope === 'block' && hit.range.from <= b.range.from && hit.range.to >= b.range.to;
    if (covered) {
      if (b.rawDetector === hit.detector) return b;
      changed = true;
      return { ...b, rawDetector: hit.detector };
    }
    if (b.rawDetector !== undefined) {
      changed = true;
      const { rawDetector: _drop, ...rest } = b;
      return rest;
    }
    return b;
  });
  return changed ? out : blocks;
}

/**
 * The mdast of `text` with this package's extensions and normalized positions. `frontMatter: false` parses a
 * slice that does not start at offset 0 of its document (no front matter there). The front matter construct is
 * only enabled when a complete block exists (`locateFrontMatter`): a failed attempt of
 * micromark-extension-frontmatter disables lists and block quotes for the rest of the document.
 */
export function parseTree(text: string, frontMatter: boolean): Root {
  const ext = frontMatter && locateFrontMatter(text) !== null ? markdownExtensions() : fragmentExtensions();
  const mdast = fromMarkdown(text, { extensions: ext.micromark, mdastExtensions: ext.fromMarkdown }) as Root;
  normalizePositions(mdast, text);
  return mdast;
}

/** Absolute range of an mdast node, or `null` for position-less nodes. */
export function rangeOf(node: { position?: { start: { offset?: number }; end: { offset?: number } } }): Range | null {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  return from === undefined || to === undefined ? null : { from, to };
}

/** Block entry of a top-level node (kind, depth, lang, alert type). */
export function classify(node: RootContent, id: string, range: Range, text: string): BlockEntry {
  const base = { id, range, node };
  switch (node.type) {
    case 'yaml':
      return { ...base, kind: 'frontmatter' };
    case 'heading':
      return { ...base, kind: 'heading', depth: node.depth };
    case 'paragraph':
      return { ...base, kind: 'paragraph' };
    case 'list':
      return { ...base, kind: 'list' };
    case 'blockquote': {
      const alert = detectAlert(node, text);
      return alert ? { ...base, kind: 'alert', alertType: alert.type } : { ...base, kind: 'blockquote' };
    }
    case 'code': {
      const lang = node.lang?.toLowerCase() ?? undefined;
      const kind: BlockKind = lang === 'mermaid' ? 'mermaid' : lang === 'math' ? 'math' : 'code';
      return lang === undefined ? { ...base, kind } : { ...base, kind, lang };
    }
    case 'math':
      return { ...base, kind: 'math' };
    case 'table':
      return { ...base, kind: 'table' };
    case 'thematicBreak':
      return { ...base, kind: 'thematicBreak' };
    case 'html':
      return { ...base, kind: 'html' };
    case 'definition':
      return { ...base, kind: 'definition' };
    case 'footnoteDefinition':
      return { ...base, kind: 'footnoteDefinition' };
    default:
      return { ...base, kind: 'raw' };
  }
}

export function buildFrontMatter(text: string, value: string, range: Range, diagnostics: ParseDiagnostic[]): FrontMatter {
  // The value sits between the first line (`---\n`) and the closing fence.
  const valueFrom = text.indexOf('\n', range.from) + 1;
  const valueRange: Range = { from: valueFrom, to: valueFrom + value.length };
  let data: Record<string, unknown> | null = null;
  let error: FrontMatter['error'];
  try {
    const parsed: unknown = value.trim() === '' ? null : parseYamlValue(value, {}, FRONT_MATTER_YAML);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch (e) {
    const err = e as { message?: string; linePos?: { line: number }[]; pos?: [number, number] };
    const line = err.linePos?.[0]?.line ?? (err.pos ? value.slice(0, err.pos[0]).split('\n').length : 1);
    error = { message: err.message ?? 'Invalid YAML', line };
    diagnostics.push({ severity: 'warning', code: 'frontmatter-invalid-yaml', message: error.message, range });
  }
  return error ? { kind: 'yaml', range, valueRange, raw: value, data, error } : { kind: 'yaml', range, valueRange, raw: value, data };
}
