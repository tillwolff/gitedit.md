import { parse, type ParsedDocument, type Range, type RawRange } from '@gitedit/markdown';
import type { Nodes, Root, RootContent } from 'mdast';
import type { ConflictOptions } from '../types';

/**
 * The one entry point to `@gitedit/markdown` `parse()` (the parser is never forked, D-06).
 *
 * Fragments (block windows, standalone verification texts) are parsed with a leading `\n` when they start with
 * `---`, so a thematic break or setext underline at the start of a fragment is never read as front matter; the
 * returned `start` is where the fragment begins in the parsed text.
 */

export interface ParsedFragment {
  /** The text that was parsed (positions of `root` refer to it). */
  readonly text: string;
  readonly root: Root;
  /** Offset of the fragment in `text`. */
  readonly start: number;
  /** End of the fragment in `text` (where the definitions suffix starts). */
  readonly end: number;
  /** Raw-syntax ranges of the parse (absolute in `text`), if the parser produced any. */
  readonly raw: readonly RawRange[];
  readonly doc: ParsedDocument;
  /** The fragment ends in an open construct that swallowed the definitions suffix; parsed without it. */
  readonly absorbed?: boolean;
}

/** Raw-syntax detection used for every parse (the parser's default: all built-in detectors). */
export type RawSyntaxOption = readonly string[] | 'all' | 'none';

let rawOption: RawSyntaxOption = 'all';

/** Sets the raw-syntax profiles used by md-bridge parses (Q-10). */
export function setRawSyntaxProfiles(option: RawSyntaxOption): void {
  rawOption = option;
}

export function rawSyntaxProfiles(): RawSyntaxOption {
  return rawOption;
}

function runParse(text: string, conflicts?: ConflictOptions | null): ParsedDocument {
  const doc = parse(text, { rawSyntax: rawOption });
  return conflicts ? withConflicts(doc, conflicts) : doc;
}

/** The raw-range detector id of git's conflict regions (projected as a `raw_block` of kind `conflict`). */
export const CONFLICT_DETECTOR = 'git-conflict';

/** What a region's first line becomes in the parse around it: a thematic break ends any block open before it. */
const BREAK = '***';
/** The most regions that do not stand alone are dropped (one per round; each round parses the page once more). */
const MAX_ROUNDS = 32;

/**
 * `doc` with git's conflict regions (FR-GIT-03, FR-GIT-07) as raw block ranges: the text is parsed again with every
 * region's lines blanked (offsets kept) and its first line a thematic break, so the blocks before a region end there and
 * the page after it starts fresh, as Read shows it. A region must stand alone in that parse (its break a top-level block
 * that nothing spans): one that does not (its first marker line inside a fence opened before it, which Read closes with
 * a fence of its own) is left to Markdown, so a record never cuts through a block. `doc.text` stays the real text; the
 * nodes come from the blanked one (equal bytes outside the regions).
 */
function withConflicts(doc: ParsedDocument, conflicts: ConflictOptions): ParsedDocument {
  const found = conflicts.regions(doc);
  let regions = found.filter((r) => lineEnd(doc.text, r.from) - r.from >= BREAK.length);
  if (regions.length < found.length) UNSTABLE.add(doc);
  for (let round = 0; regions.length > 0 && round < MAX_ROUNDS; round++) {
    const masked = parse(mask(doc.text, regions), { rawSyntax: rawOption });
    // Only the first region that does not stand alone is dropped per round: blanking it can break the ones after it
    // (it blanked a fence that closes the block it starts in), never the ones before.
    const bad = regions.findIndex((r) => !standsAlone(masked, r));
    if (bad < 0) {
      const own = regions.map((r): RawRange => ({ detector: CONFLICT_DETECTOR, scope: 'block', range: { from: r.from, to: r.to }, label: 'Conflict' }));
      const other = (masked.raw ?? []).filter((x) => !regions.some((r) => x.range.from < r.to && r.from < x.range.to));
      const raw = [...other, ...own].sort((a, b) => a.range.from - b.range.from);
      const out = { ...masked, text: doc.text, raw };
      if (UNSTABLE.has(doc)) UNSTABLE.add(out);
      return out;
    }
    UNSTABLE.add(doc);
    regions = regions.filter((_, i) => i !== bad);
  }
  return doc;
}

/** Parses in which the finder found a region that is left to Markdown (see {@link conflictsUnstable}). */
const UNSTABLE = new WeakSet<ParsedDocument>();

/**
 * The finder found a conflict region in `doc` that the parse left to Markdown (it does not stand alone). Its marker lines
 * are then Markdown in ordinary blocks while the finder still pairs them with lines far away, so a block window would
 * read them differently from the whole page: md-bridge re-projects such a page in full on every change.
 */
export function conflictsUnstable(doc: ParsedDocument): boolean {
  return UNSTABLE.has(doc);
}

function lineEnd(text: string, from: number): number {
  const nl = text.indexOf('\n', from);
  return nl < 0 ? text.length : nl;
}

function mask(text: string, regions: readonly Range[]): string {
  let out = '';
  let kept = 0;
  for (const r of regions) {
    const firstEnd = lineEnd(text, r.from);
    out += text.slice(kept, r.from) + BREAK.padEnd(firstEnd - r.from, ' ') + text.slice(firstEnd, r.to).replace(/[^\n]/g, ' ');
    kept = r.to;
  }
  return out + text.slice(kept);
}

/** The region's break is a top-level block of its own and no block spans into the region. */
function standsAlone(masked: ParsedDocument, r: Range): boolean {
  let at = false;
  for (const n of masked.mdast.children) {
    const s = startOf(n);
    const e = endOf(n);
    if (s === r.from) {
      if (n.type !== 'thematicBreak' || e > r.to) return false;
      at = true;
    } else if (s < r.to && e > r.from) return false;
  }
  return at;
}

/** Parses a whole document (front matter allowed); `conflicts`: the page's conflict regions become raw blocks. */
export function parseDocument(text: string, conflicts?: ConflictOptions | null): ParsedDocument {
  return runParse(text, conflicts);
}

/**
 * Parses `fragment` as a slice in the middle of a document, followed by `suffix` (link reference definitions
 * that make references resolve; their nodes lie at or after `end` and are ignored by callers). `docStart`: the
 * fragment starts the document, so a leading `---` block may be front matter.
 */
export function parseFragment(fragment: string, suffix = '', docStart = false, conflicts?: ConflictOptions | null): ParsedFragment {
  const lead = !docStart && fragment.startsWith('---') ? '\n' : '';
  const end = lead.length + fragment.length;
  const text = lead + fragment + suffix;
  const doc = runParse(text, conflicts);
  if (suffix !== '') {
    // An open construct at the end of the fragment (an unclosed fence, an HTML block that runs to its end marker)
    // swallows the definitions: parse again without them (`absorbed` tells callers references may be unresolved).
    const last = doc.mdast.children.findLast((n) => (n.position?.start.offset ?? 0) < end);
    if (last && (last.position?.end.offset ?? 0) > end) {
      const plain = lead + fragment;
      const again = runParse(plain, conflicts);
      return { text: plain, root: again.mdast, start: lead.length, end, raw: again.raw ?? [], doc: again, absorbed: true };
    }
  }
  return { text, root: doc.mdast, start: lead.length, end, raw: doc.raw ?? [], doc };
}

/** Top-level nodes of a fragment parse that belong to the fragment (not to the definitions suffix). */
export function fragmentNodes(f: ParsedFragment): RootContent[] {
  const out: RootContent[] = [];
  for (const n of f.root.children) {
    const s = n.position?.start.offset ?? 0;
    if (s >= f.end) break;
    out.push(n);
  }
  return out;
}

export const startOf = (n: Nodes): number => n.position?.start.offset ?? 0;
export const endOf = (n: Nodes): number => n.position?.end.offset ?? startOf(n);

const entityCache = new Map<string, string | null>();

/**
 * Decodes a named character reference (`&copy;`) exactly like the parser does, or returns `null` when the parser
 * keeps it literally. Uses the parser itself (cached) so md-bridge and micromark can never disagree.
 */
export function decodeNamedEntity(entity: string): string | null {
  const hit = entityCache.get(entity);
  if (hit !== undefined) return hit;
  let decoded: string | null = null;
  try {
    const root = parse(`a${entity}`, { rawSyntax: 'none' }).mdast;
    const p = root.children[0];
    if (p && p.type === 'paragraph' && p.children.length === 1 && p.children[0]!.type === 'text') {
      const v = p.children[0].value.slice(1);
      decoded = v === entity ? null : v;
    }
  } catch {
    decoded = null;
  }
  entityCache.set(entity, decoded);
  return decoded;
}
