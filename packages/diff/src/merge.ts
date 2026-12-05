import { parse, type Range } from '@gitedit/markdown';
import { type RelPath } from '@gitedit/platform';
import { normalizeLineBreaks } from '@gitedit/text';
import { diffMarkdown } from './engine';
import { merge3, type MergeLevel, type MergeStyle } from './internal/diff3';
import { splitRecords } from './internal/lines';
import { parseMarkers } from './internal/markers';
import { continueNumbering, renumberFollowing, widenToBlocks, type RawPart } from './internal/mergecore';
import { headingIndex, headingText } from './internal/source';
import { segmentWords, wordDiff } from './internal/words';
import type { PageDiff, RenderedDiffBlock } from './types';
import { runsForSide, toRenderedDiffBlocks } from './view';

export type { MergeLevel, MergeStyle } from './internal/diff3';

/**
 * Merge-conflict model for the Merge screen (FR-GIT-07, design-specs/Merge.md). Built from the three index stages
 * (base = stage 1, mine = the current branch, theirs = the incoming branch) or from a working-tree file that already
 * holds git's conflict markers. The design says "Mine"/"Theirs" and labels them with branch names; during a rebase
 * git's ours/theirs swap, so callers map by branch label, never by git's words.
 *
 * Algorithm: git's own 3-way line merge (a port of xdiff's `xdl_merge`; see internal/diff3.ts), so the regions are
 * exactly the conflicts git writes into the working tree (FR-GIT-11) and the counts match `git merge-tree`. With
 * `granularity: 'blocks'` regions widen so they never split a list item, a paragraph, a code block or a table, and
 * regions that meet are joined (the Mine/Theirs panes then always render whole blocks). Word-level highlights compare
 * mine with theirs inside each region; {@link diffConflictRegion} gives block-level detail for the panes.
 *
 * Text is canonical (LF): callers decode stage blobs with `@gitedit/text` and encode the result with the working
 * file's encoding, so line endings and BOM survive (FR-EDIT-02).
 */

export interface ConflictRegion {
  readonly id: string;
  /** 1-based within the page ("Conflict 2"). */
  readonly index: number;
  /** Heading above the region, e.g. "Deploy steps" (pane context). */
  readonly contextHeading: string | null;
  /** Label for the collapsed context in resolved state ("Intro and warning"). */
  readonly summaryLabel: string | null;
  /** 1-based line where the region starts in the result (mine's lines for earlier regions; source view gutters). */
  readonly startLine: number;
  /** Region texts without the final line break (`base` is `null` without a common ancestor). */
  readonly base: string | null;
  readonly mine: string;
  readonly theirs: string;
  /** Word-level differences, as ranges into `mine` / `theirs`. */
  readonly mineHighlights: readonly Range[];
  readonly theirsHighlights: readonly Range[];
  /**
   * Exact region texts including line breaks (`''` = no lines on that side). {@link applyResolutions} uses them so the
   * result is byte-exact; absent in hand-made fixtures, then derived from `mine`/`theirs`.
   */
  readonly exact?: { readonly base: string | null; readonly mine: string; readonly theirs: string };
}

export type Resolution =
  | { readonly kind: 'mine' }
  | { readonly kind: 'theirs' }
  /** "kept both, yours first" */
  | { readonly kind: 'both'; readonly order: 'mine-first' | 'theirs-first' }
  /** The user's own Markdown; `''` removes the region ("This step is removed."). */
  | { readonly kind: 'edited'; readonly text: string };

export type MergeSegment = { readonly kind: 'clean'; readonly text: string } | { readonly kind: 'conflict'; readonly regionId: string };

export interface MergeDocument {
  readonly path: RelPath;
  readonly mineLabel: string;
  readonly theirsLabel: string;
  readonly segments: readonly MergeSegment[];
  readonly regions: readonly ConflictRegion[];
  /** Marker style for unresolved regions in {@link applyResolutions} (default `merge`). */
  readonly style?: MergeStyle;
  readonly baseLabel?: string;
  /** Conflict marker length for unresolved regions (default 7; the `conflict-marker-size` attribute). */
  readonly markerSize?: number;
}

export interface MergeInput {
  readonly path: RelPath;
  readonly base: string | null;
  readonly mine: string;
  readonly theirs: string;
  readonly mineLabel: string;
  readonly theirsLabel: string;
  /** `merge` (git's default) or `diff3` (`merge.conflictStyle`), which also changes the region boundaries like git. */
  readonly style?: MergeStyle;
  /** xdiff merge level: `zealous` = `git merge` (default), `zealous-alnum` = `git merge-file`. */
  readonly level?: MergeLevel;
  /** `lines` (default): git's regions. `blocks`: widened to whole blocks (see module docs). */
  readonly granularity?: 'lines' | 'blocks';
  /**
   * `words`: a region whose sides changed different words (one paragraph edited at two places, or neighbouring lines)
   * merges word by word; only text both sides changed differently stays a region. For an open page whose file changed
   * on disk ({@link mergeTexts}, FR-REPO-09), never for git merges (their regions are git's conflicts, FR-GIT-11).
   */
  readonly refine?: 'words';
  readonly baseLabel?: string;
  /**
   * The length of the markers git writes into the file (its `conflict-marker-size` attribute, default 7), kept as
   * {@link MergeDocument.markerSize} for the regions left unresolved (FR-GIT-07).
   */
  readonly markerSize?: number;
}

/**
 * The longest marker a document keeps ({@link MergeDocument.markerSize}); a longer `conflict-marker-size` (git accepts
 * up to 2^31 - 1) counts as git's default, since four lines of it per unresolved region would not fit in memory.
 */
export const MAX_MARKER_SIZE = 1 << 20;

/** `size` when it is a marker length other than git's default that a document keeps, else `undefined` (seven). */
function keptMarkerSize(size: number | undefined): number | undefined {
  return size !== undefined && size !== 7 && Number.isInteger(size) && size >= 1 && size <= MAX_MARKER_SIZE ? size : undefined;
}

/** `doc` with the marker length of the input when it keeps one ({@link keptMarkerSize}). */
function withMarkerSize(doc: MergeDocument, size: number | undefined): MergeDocument {
  const kept = keptMarkerSize(size);
  return kept === undefined ? doc : { ...doc, markerSize: kept };
}

const stripFinal = (s: string) => (s.endsWith('\n') ? s.slice(0, -1) : s);
const withNl = (s: string) => (s === '' || s.endsWith('\n') ? s : `${s}\n`);

/** Builds the merge document from the three index stages (stage 1 may be missing: add/add conflicts). */
export function buildMergeDocument(input: MergeInput): MergeDocument {
  let parts = rawParts(input.base, input.mine, input.theirs, input);
  if (input.refine === 'words') parts = refineWords(parts);
  if (input.granularity === 'blocks') parts = widenToBlocks(parts);
  return withMarkerSize(assemble(input.path, input.mineLabel, input.theirsLabel, parts, input.style ?? 'merge', input.baseLabel), input.markerSize);
}

/**
 * Combines two edits of one text the way an open page combines its edits not written yet with a change made on disk
 * (FR-REPO-09): git's line merge, then word by word where both changed the same lines (`refine: 'words'`). `null` when
 * both changed the same words differently; {@link buildMergeDocument} with `refine: 'words'` then has the regions to
 * decide.
 */
export function mergeTexts(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || base === theirs) return mine;
  if (base === mine) return theirs;
  const parts = refineWords(rawParts(base, mine, theirs, {}));
  return parts.every((p) => p.kind === 'clean') ? parts.map((p) => (p as { text: string }).text).join('') : null;
}

function rawParts(base: string | null, mine: string, theirs: string, o: { readonly style?: MergeStyle; readonly level?: MergeLevel }): RawPart[] {
  const [rb, rm, rt] = [splitRecords(base ?? ''), splitRecords(mine), splitRecords(theirs)];
  return merge3(rb, rm, rt, { style: o.style ?? 'merge', level: o.level ?? 'zealous' }).map((p) =>
    p.kind === 'clean'
      ? p
      : {
          kind: 'conflict',
          mine: rm.slice(p.mine[0], p.mine[1]).join(''),
          theirs: rt.slice(p.theirs[0], p.theirs[1]).join(''),
          base: base === null ? null : rb.slice(p.base[0], p.base[1]).join(''),
        },
  );
}

/**
 * {@link MergeInput.refine} `words`: each conflict is merged again over its words (`segmentWords`; whitespace runs are
 * tokens of their own, so words next to each other never touch). Changes that touch or overlap stay a conflict, as in
 * git's line merge, but only the lines holding them: the rest of git's region is combined (on both sides of a line
 * that stays a conflict too), so neither choice drops a change the other side made elsewhere. Clean parts next to each
 * other are joined.
 */
function refineWords(parts: readonly RawPart[]): RawPart[] {
  const out: RawPart[] = [];
  const clean = (text: string) => {
    if (text === '') return;
    const last = out[out.length - 1];
    if (last?.kind === 'clean') out[out.length - 1] = { kind: 'clean', text: last.text + text };
    else out.push({ kind: 'clean', text });
  };
  const words = (s: string) => segmentWords(s).map((w) => w.text);
  for (const p of parts) {
    if (p.kind === 'clean' || p.base === null) {
      if (p.kind === 'clean') clean(p.text);
      else out.push(p);
      continue;
    }
    const [wb, wm, wt] = [words(p.base), words(p.mine), words(p.theirs)];
    // Git's region is whole lines; a word conflict widens to the lines it is on (`zone`), the combined words stay.
    let done = '';
    let zone: { base: string; mine: string; theirs: string } | null = null;
    const close = () => {
      clean(done);
      done = '';
      if (zone) out.push({ kind: 'conflict', ...zone });
      zone = null;
    };
    for (const m of merge3(wb, wm, wt)) {
      if (m.kind === 'conflict') {
        const [b, mi, th] = [wb.slice(...m.base).join(''), wm.slice(...m.mine).join(''), wt.slice(...m.theirs).join('')];
        if (zone) {
          zone.base += b;
          zone.mine += mi;
          zone.theirs += th;
          continue;
        }
        const lineStart = done.lastIndexOf('\n') + 1;
        const head = done.slice(lineStart);
        done = done.slice(0, lineStart);
        zone = { base: head + b, mine: head + mi, theirs: head + th };
        continue;
      }
      if (!zone) {
        done += m.text;
        continue;
      }
      const nl = m.text.indexOf('\n');
      const rest = nl < 0 ? m.text : m.text.slice(0, nl + 1);
      const z: { base: string; mine: string; theirs: string } = zone;
      z.base += rest;
      z.mine += rest;
      z.theirs += rest;
      if (nl < 0) continue;
      const after = m.text.slice(nl + 1);
      close();
      done = after;
    }
    close();
  }
  return out;
}

export interface MarkerInput {
  readonly path: RelPath;
  /** Working-tree text (canonical) with git's conflict markers. */
  readonly text: string;
  /** Labels to show; default: the labels written in the first marker block. */
  readonly mineLabel?: string;
  readonly theirsLabel?: string;
  /** Marker length (`conflict-marker-size` attribute, default 7; above {@link MAX_MARKER_SIZE}, 7). */
  readonly markerSize?: number;
  readonly granularity?: 'lines' | 'blocks';
}

/**
 * Builds the merge document from a file that already contains git's conflict markers (a merge started here or in
 * another tool; FR-GIT-14). Regions are exactly git's blocks; `base` comes from diff3-style `|||||||` sections.
 */
export function buildMergeDocumentFromMarkers(input: MarkerInput): MergeDocument {
  const size = keptMarkerSize(input.markerSize) ?? 7;
  const mp = parseMarkers(input.text, size);
  const first = mp.find((p) => p.kind === 'conflict');
  const style: MergeStyle = mp.some((p) => p.kind === 'conflict' && p.base !== null) ? 'diff3' : 'merge';
  let parts: RawPart[] = mp.map((p) => (p.kind === 'clean' ? p : { kind: 'conflict', mine: p.mine, theirs: p.theirs, base: p.base }));
  if (input.granularity === 'blocks') parts = widenToBlocks(parts);
  const labels = first?.kind === 'conflict' ? first.labels : null;
  const doc = assemble(
    input.path,
    input.mineLabel ?? labels?.mine ?? 'mine',
    input.theirsLabel ?? labels?.theirs ?? 'theirs',
    parts,
    style,
    labels?.base ?? undefined,
  );
  return withMarkerSize(doc, size);
}

/** Whether a canonical text contains at least one complete conflict-marker block. */
export function hasConflictMarkers(text: string, markerSize = 7): boolean {
  return parseMarkers(text, markerSize).some((p) => p.kind === 'conflict');
}

function assemble(
  path: RelPath,
  mineLabel: string,
  theirsLabel: string,
  parts: readonly RawPart[],
  style: MergeStyle,
  baseLabel: string | undefined,
): MergeDocument {
  const segments: MergeSegment[] = [];
  const regions: ConflictRegion[] = [];
  let allMine = '';
  const starts: number[] = [];
  for (const p of parts) {
    if (p.kind === 'clean') {
      segments.push({ kind: 'clean', text: p.text });
      allMine += p.text;
      continue;
    }
    starts.push(splitRecords(allMine).length + 1);
    segments.push({ kind: 'conflict', regionId: `c${starts.length}` });
    allMine += p.mine;
  }
  const mineLines = splitRecords(allMine).map((r) => (r.endsWith('\n') ? r.slice(0, -1) : r));
  const heads = headingIndex(mineLines);
  let k = 0;
  for (const p of parts) {
    if (p.kind !== 'conflict') continue;
    const index = k + 1;
    const startLine = starts[k++]!;
    const id = `c${index}`;
    const mine = stripFinal(p.mine);
    const theirs = stripFinal(p.theirs);
    const hl = mine.length + theirs.length > 50_000 ? { mine: [], theirs: [] } : highlights(mine, theirs);
    regions.push({
      id,
      index,
      contextHeading: heads[startLine - 2] ?? null,
      summaryLabel: summaryLabel(mine, afterTitle(mineLines, startLine)),
      startLine,
      base: p.base === null ? null : stripFinal(p.base),
      mine,
      theirs,
      mineHighlights: hl.mine,
      theirsHighlights: hl.theirs,
      exact: { base: p.base, mine: p.mine, theirs: p.theirs },
    });
  }
  return { path, mineLabel, theirsLabel, segments, regions, style, ...(baseLabel ? { baseLabel } : {}) };
}

function highlights(mine: string, theirs: string): { mine: Range[]; theirs: Range[] } {
  const w = wordDiff(mine, theirs);
  const ranges = (runs: readonly { op: '' | 'add' | 'del'; text: string }[], op: 'add' | 'del') => {
    const out: Range[] = [];
    let pos = 0;
    for (const r of runs) {
      if (r.op === op) {
        const lead = r.text.length - r.text.trimStart().length;
        const trail = r.text.length - r.text.trimEnd().length;
        if (r.text.trim()) out.push({ from: pos + lead, to: pos + r.text.length - trail });
      }
      pos += r.text.length;
    }
    return out;
  };
  return { mine: ranges(w.old, 'del'), theirs: ranges(w.new, 'add') };
}

/** The region follows the page title directly (only blank lines between): its first paragraph is the intro. */
function afterTitle(lines: readonly string[], startLine: number): boolean {
  for (let i = startLine - 2; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    return /^ {0,3}#(\s|$)/.test(l);
  }
  return false;
}

/** "Intro, warning and Pipeline section", "Step 2", "List items": what a region holds (mine side). */
function summaryLabel(text: string, intro: boolean): string | null {
  if (!text.trim()) return null;
  const doc = parse(text);
  const parts: string[] = [];
  let sectionDepth = 0;
  doc.blocks.forEach((b, i) => {
    if (b.kind === 'frontmatter') return;
    if (b.kind === 'heading') {
      const depth = b.depth ?? 1;
      if (sectionDepth && depth > sectionDepth) return;
      sectionDepth = depth;
      parts.push(`${headingText(text.slice(b.range.from, b.range.to).replace(/^#+\s*/, ''))} section`);
      return;
    }
    if (sectionDepth) return;
    let label: string;
    switch (b.kind) {
      case 'paragraph':
        label = intro && i === 0 ? 'intro' : 'paragraph';
        break;
      case 'alert':
        label = (b.alertType ?? 'note').toLowerCase();
        break;
      case 'list': {
        const n = b.node as unknown as { ordered?: boolean; start?: number | null; children?: unknown[] };
        const count = n.children?.length ?? 0;
        const start = n.start ?? 1;
        label = n.ordered ? (count === 1 ? `step ${start}` : `steps ${start}–${start + count - 1}`) : count === 1 ? 'list item' : 'list items';
        break;
      }
      case 'code':
        label = 'code block';
        break;
      case 'mermaid':
        label = 'diagram';
        break;
      case 'math':
        label = 'formula';
        break;
      case 'table':
        label = 'table';
        break;
      case 'blockquote':
        label = 'quote';
        break;
      default:
        label = 'block';
    }
    if (parts[parts.length - 1] !== label) parts.push(label);
  });
  if (!parts.length) return null;
  const list = parts.length <= 3 ? parts : [...parts.slice(0, 2), `${parts.length - 2} more`];
  const s = list.length === 1 ? list[0]! : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface MergeResult {
  /** The result text (canonical). Unresolved regions keep git-style conflict markers so nothing is lost. */
  readonly text: string;
  readonly unresolved: readonly string[];
  /**
   * Ranges of each resolved region's text in `text` with its origin (tints: mine/theirs/edited): UTF-16 offsets
   * `[from, to)` without the final line break; `both` gives two entries; an empty edit gives `from === to`.
   */
  readonly origins: readonly { readonly regionId: string; readonly from: number; readonly to: number; readonly origin: 'mine' | 'theirs' | 'edited' }[];
  /** Every region's range in `text` (unresolved ones cover their markers). */
  readonly ranges: readonly { readonly regionId: string; readonly from: number; readonly to: number; readonly state: Resolution['kind'] | 'unresolved' }[];
}

function exactOf(r: ConflictRegion): { base: string | null; mine: string; theirs: string } {
  return r.exact ?? { base: r.base === null ? null : withNl(r.base), mine: withNl(r.mine), theirs: withNl(r.theirs) };
}

/**
 * Applies resolutions and returns the result text. Text outside the regions is copied unchanged. Ordered lists after a
 * region are renumbered when the region adds or removes numbered items (Merge.md "Renumbering": both → following items
 * shift by one), only if the list uses sequential numbering; with `both`, the second version's items continue the
 * first's numbering.
 */
export function applyResolutions(doc: MergeDocument, resolutions: Readonly<Record<string, Resolution | null>>): MergeResult {
  const byId = new Map(doc.regions.map((r) => [r.id, r]));
  type Piece =
    | { kind: 'clean'; text: string }
    | { kind: 'region'; region: ConflictRegion; res: Resolution | null; parts: { origin: 'mine' | 'theirs' | 'edited' | null; text: string }[] };
  const pieces: Piece[] = [];
  doc.segments.forEach((seg, si) => {
    if (seg.kind === 'clean') {
      pieces.push({ kind: 'clean', text: seg.text });
      return;
    }
    const r = byId.get(seg.regionId);
    if (!r) return;
    const ex = exactOf(r);
    const res = resolutions[r.id] ?? null;
    const isLast = doc.segments.slice(si + 1).every((s) => s.kind === 'clean' && s.text === '');
    let parts: { origin: 'mine' | 'theirs' | 'edited' | null; text: string }[];
    if (!res) {
      const size = doc.markerSize ?? 7;
      const label = (s: string | undefined) => (s ? ` ${s}` : '');
      let t = `${'<'.repeat(size)}${label(doc.mineLabel)}\n${withNl(ex.mine)}`;
      if (doc.style === 'diff3') t += `${'|'.repeat(size)}${label(doc.baseLabel ?? 'base')}\n${withNl(ex.base ?? '')}`;
      t += `${'='.repeat(size)}\n${withNl(ex.theirs)}${'>'.repeat(size)}${label(doc.theirsLabel)}\n`;
      parts = [{ origin: null, text: t }];
    } else if (res.kind === 'mine') parts = [{ origin: 'mine', text: ex.mine }];
    else if (res.kind === 'theirs') parts = [{ origin: 'theirs', text: ex.theirs }];
    else if (res.kind === 'both') {
      const [o1, o2] = res.order === 'theirs-first' ? (['theirs', 'mine'] as const) : (['mine', 'theirs'] as const);
      const t1 = ex[o1];
      const t2 = continueNumbering(t1, ex[o2]);
      parts = [
        { origin: o1, text: t2 && t1 ? withNl(t1) : t1 },
        { origin: o2, text: t2 },
      ];
    } else {
      const t = normalizeLineBreaks(res.text);
      const keepNoEol = isLast && !ex.mine.endsWith('\n') && ex.mine !== '';
      parts = t === '' ? [] : [{ origin: 'edited', text: keepNoEol ? t.replace(/\n$/, '') : withNl(t) }];
    }
    pieces.push({ kind: 'region', region: r, res, parts });
  });
  // Renumber the ordered list right after each resolved region.
  pieces.forEach((p, k) => {
    if (p.kind !== 'region' || !p.res) return;
    const next = pieces[k + 1];
    if (next?.kind !== 'clean') return;
    const prev = pieces[k - 1];
    next.text = renumberFollowing(p.parts.map((x) => x.text).join(''), exactOf(p.region).mine, prev?.kind === 'clean' ? prev.text : '', next.text);
  });
  let text = '';
  const unresolved: string[] = [];
  const origins: { regionId: string; from: number; to: number; origin: 'mine' | 'theirs' | 'edited' }[] = [];
  const ranges: { regionId: string; from: number; to: number; state: Resolution['kind'] | 'unresolved' }[] = [];
  for (const p of pieces) {
    if (p.kind === 'clean') {
      text += p.text;
      continue;
    }
    const start = text.length;
    if (!p.res) unresolved.push(p.region.id);
    if (p.res && p.parts.length === 0) origins.push({ regionId: p.region.id, from: start, to: start, origin: 'edited' });
    for (const part of p.parts) {
      const from = text.length;
      text += part.text;
      if (part.origin && part.text)
        origins.push({ regionId: p.region.id, from, to: part.text.endsWith('\n') ? text.length - 1 : text.length, origin: part.origin });
    }
    ranges.push({ regionId: p.region.id, from: start, to: text.length, state: p.res ? p.res.kind : 'unresolved' });
  }
  return { text, unresolved, origins, ranges };
}

/** The default text of the inline editor for a region (Merge.md `startEdit`): current result, or both versions. */
export function initialEditText(region: ConflictRegion, current: Resolution | null): string {
  if (current?.kind === 'edited') return current.text;
  if (current?.kind === 'mine') return region.mine;
  if (current?.kind === 'theirs') return region.theirs;
  if (current?.kind === 'both') {
    const [a, b] = current.order === 'mine-first' ? [region.mine, region.theirs] : [region.theirs, region.mine];
    return `${a}\n${stripFinal(continueNumbering(withNl(a), withNl(b)))}`;
  }
  return `${region.mine}\n${stripFinal(continueNumbering(withNl(region.mine), withNl(region.theirs)))}`;
}

/** Merge board ticks (`pick(m, t)`): tick one or both versions; both keeps yours first; an own edit unticks both. */
export function toggleResolution(current: Resolution | null, side: 'mine' | 'theirs'): Resolution | null {
  const useMine = current?.kind === 'mine' || current?.kind === 'both';
  const useTheirs = current?.kind === 'theirs' || current?.kind === 'both';
  const m = side === 'mine' ? !useMine : useMine;
  const t = side === 'theirs' ? !useTheirs : useTheirs;
  if (m && t) return { kind: 'both', order: current?.kind === 'both' ? current.order : 'mine-first' };
  return m ? { kind: 'mine' } : t ? { kind: 'theirs' } : null;
}

/** Whether a version's checkbox is ticked (`useMine` / `useTheirs`). */
export function isTicked(current: Resolution | null, side: 'mine' | 'theirs'): boolean {
  return current?.kind === 'both' || current?.kind === side;
}

/** Merge board copy (`SUMMARY`): "kept yours", "kept the version from main", "kept both, yours first", "your own text". */
export function resolutionSummary(r: Resolution, theirsLabel: string): string {
  switch (r.kind) {
    case 'mine':
      return 'kept yours';
    case 'theirs':
      return `kept the version from ${theirsLabel}`;
    case 'both':
      return r.order === 'mine-first' ? 'kept both, yours first' : 'kept both, theirs first';
    case 'edited':
      return 'your own text';
  }
}

/** Resolved / total counts ("1 of 3 conflicts resolved", "2 left"). */
export function mergeCounts(
  doc: MergeDocument,
  resolutions: Readonly<Record<string, Resolution | null>>,
): { readonly total: number; readonly resolved: number; readonly left: number } {
  const total = doc.regions.length;
  const resolved = doc.regions.filter((r) => resolutions[r.id]).length;
  return { total, resolved, left: total - resolved };
}

/**
 * Snapshot undo/redo stack (Merge.md: every tick, Done and Reset is one step; Ctrl Z / Ctrl Shift Z). Generic so the
 * app can store `{ resolutions }` snapshots.
 */
export class UndoStack<T> {
  #past: T[] = [];
  #future: T[] = [];
  #present: T;

  constructor(initial: T) {
    this.#present = initial;
  }

  get present(): T {
    return this.#present;
  }
  get canUndo(): boolean {
    return this.#past.length > 0;
  }
  get canRedo(): boolean {
    return this.#future.length > 0;
  }

  /** Records a new state; clears the redo stack. */
  push(next: T): void {
    this.#past.push(this.#present);
    this.#present = next;
    this.#future = [];
  }

  undo(): T {
    const prev = this.#past.pop();
    if (prev === undefined) return this.#present;
    this.#future.unshift(this.#present);
    this.#present = prev;
    return prev;
  }

  redo(): T {
    const next = this.#future.shift();
    if (next === undefined) return this.#present;
    this.#past.push(this.#present);
    this.#present = next;
    return next;
  }
}

export type ResolutionMap = Readonly<Record<string, Resolution | null>>;

/**
 * The Merge board's state machine for one page: resolutions per region with snapshot undo/redo. Every `resolve`
 * (tick, Done, Reset) is one undo step, even when it does not change anything (the board's `commit`); the inline
 * editor's draft is UI state and never enters the history.
 */
export class MergeResolver {
  readonly doc: MergeDocument;
  readonly #history: UndoStack<ResolutionMap>;

  constructor(doc: MergeDocument, initial: ResolutionMap = {}) {
    this.doc = doc;
    this.#history = new UndoStack<ResolutionMap>({ ...initial });
  }

  get resolutions(): ResolutionMap {
    return this.#history.present;
  }
  get canUndo(): boolean {
    return this.#history.canUndo;
  }
  get canRedo(): boolean {
    return this.#history.canRedo;
  }

  resolution(regionId: string): Resolution | null {
    return this.resolutions[regionId] ?? null;
  }

  /** `null` resets the region (Reset). */
  resolve(regionId: string, r: Resolution | null): void {
    this.#history.push({ ...this.resolutions, [regionId]: r });
  }

  /** "Use mine" / "Use theirs" checkbox. */
  toggle(regionId: string, side: 'mine' | 'theirs'): void {
    this.resolve(regionId, toggleResolution(this.resolution(regionId), side));
  }

  /** Editor "Done": the user's own text. */
  edit(regionId: string, text: string): void {
    this.resolve(regionId, { kind: 'edited', text });
  }

  reset(regionId: string): void {
    this.resolve(regionId, null);
  }

  undo(): ResolutionMap {
    return this.#history.undo();
  }

  redo(): ResolutionMap {
    return this.#history.redo();
  }

  counts(): { readonly total: number; readonly resolved: number; readonly left: number } {
    return mergeCounts(this.doc, this.resolutions);
  }

  result(): MergeResult {
    return applyResolutions(this.doc, this.resolutions);
  }
}

/** Block-level and word-level detail of one region for the Mine/Theirs panes (Merge.md §2.2 "Version panes"). */
export interface RegionDetail {
  /** Rendered diff mine → theirs (mine is the old side). */
  readonly diff: PageDiff;
  /** Blocks for the Mine pane: theirs-only blocks dropped, `del` runs = words that differ. */
  readonly mine: readonly RenderedDiffBlock[];
  /** Blocks for the Theirs pane: mine-only blocks dropped, `add` runs = words that differ. */
  readonly theirs: readonly RenderedDiffBlock[];
}

function sideBlock(b: RenderedDiffBlock, side: 'old' | 'new'): RenderedDiffBlock {
  switch (b.type) {
    case 'heading':
    case 'paragraph':
    case 'listItem':
    case 'alert':
      return { ...b, runs: runsForSide(b.runs, side) };
    case 'code':
      return {
        ...b,
        lines: b.lines.filter((l) => l.op !== (side === 'old' ? 'add' : 'del')).map((l) => (l.runs ? { ...l, runs: runsForSide(l.runs, side) } : l)),
      };
    case 'table':
      return {
        ...b,
        head: b.head.map((h) => runsForSide(h, side)),
        rows: b.rows.filter((r) => r.change !== (side === 'old' ? 'add' : 'del')).map((r) => ({ ...r, cells: r.cells.map((c) => runsForSide(c, side)) })),
      };
    default:
      return b;
  }
}

export function diffConflictRegion(region: Pick<ConflictRegion, 'mine' | 'theirs'>, o: { readonly ignoreWhitespace?: boolean } = {}): RegionDetail {
  const diff = diffMarkdown(region.mine, region.theirs, { ignoreWhitespace: o.ignoreWhitespace === true, oldRev: 'mine', newRev: 'theirs' });
  const blocks = toRenderedDiffBlocks(diff, { collapseUnchanged: false });
  return {
    diff,
    mine: blocks.filter((b) => b.change !== 'add').map((b) => sideBlock(b, 'old')),
    theirs: blocks.filter((b) => b.change !== 'del').map((b) => sideBlock(b, 'new')),
  };
}
