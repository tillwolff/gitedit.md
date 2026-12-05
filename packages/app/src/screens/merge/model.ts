/**
 * Pure view logic of the Merge screen (design-specs/Merge.md; FR-GIT-07, FR-GIT-14). Everything here works on the
 * {@link ConflictedPageView} the service returns: it splits the result into clean text and regions, numbers lines
 * the way the board does, picks the context shown around the active conflict (the section heading above, the
 * paragraph after, folds for the rest) and builds the board's copy. No React, no DOM.
 */
import type { ConflictedPageView, GitStateView, MergeSessionView, Resolution } from '../../services/types';
import { plural } from '../../services/format';

export type Origin = 'mine' | 'theirs' | 'edited';
export type RegionState = Resolution['kind'] | 'unresolved';
export type PageRegion = ConflictedPageView['regions'][number];

export interface CleanPiece {
  readonly kind: 'clean';
  readonly text: string;
}

export interface RegionPiece {
  readonly kind: 'region';
  readonly id: string;
  readonly state: RegionState;
  /** The region's text in the result by origin (no final line break). Empty when unresolved or edited to nothing. */
  readonly parts: readonly { readonly origin: Origin; readonly text: string }[];
}

export type Piece = CleanPiece | RegionPiece;

type Range = NonNullable<ConflictedPageView['resultRanges']>[number];

const nl = (s: string) => {
  let n = 0;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) n++;
  return n;
};

/** Lines of a text without the final line break (`''` → no lines). */
export function linesOf(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Locates every region in `resultText` when the service did not send `resultRanges`: resolved regions span their
 * origins (plus the final line break), unresolved ones their git conflict markers.
 */
export function deriveRanges(page: ConflictedPageView): Range[] {
  const text = page.resultText;
  const out: Range[] = [];
  let cursor = 0;
  for (const r of page.regions) {
    const os = page.resultOrigins.filter((o) => o.regionId === r.id);
    if (r.resolution) {
      if (os.length === 0) continue;
      const from = Math.min(...os.map((o) => o.from));
      let to = Math.max(...os.map((o) => o.to));
      if (text[to] === '\n') to++;
      out.push({ regionId: r.id, from, to, state: r.resolution.kind });
      cursor = to;
      continue;
    }
    const start = /^<{7}(?: .*)?$/m.exec(text.slice(cursor));
    if (!start) continue;
    const from = cursor + start.index;
    const endMarker = /^>{7}(?: .*)?$/m.exec(text.slice(from));
    if (!endMarker) continue;
    let to = from + endMarker.index + endMarker[0].length;
    if (text[to] === '\n') to++;
    out.push({ regionId: r.id, from, to, state: 'unresolved' });
    cursor = to;
  }
  return out;
}

/** The result split into clean text and regions, in document order. */
export function resultPieces(page: ConflictedPageView): Piece[] {
  const text = page.resultText;
  const ranges = [...(page.resultRanges ?? deriveRanges(page))].sort((a, b) => a.from - b.from);
  const pieces: Piece[] = [];
  let cursor = 0;
  for (const r of ranges) {
    pieces.push({ kind: 'clean', text: text.slice(cursor, r.from) });
    const parts = page.resultOrigins
      .filter((o) => o.regionId === r.regionId && o.from >= r.from && o.to <= r.to && o.to > o.from)
      .sort((a, b) => a.from - b.from)
      .map((o) => ({ origin: o.origin, text: text.slice(o.from, o.to) }));
    pieces.push({ kind: 'region', id: r.regionId, state: r.state, parts: r.state === 'unresolved' ? [] : parts });
    cursor = r.to;
  }
  pieces.push({ kind: 'clean', text: text.slice(cursor) });
  return pieces;
}

/** The merge document before resolutions (pane context): `segments` when the service sends them, else the result. */
export function panePieces(page: ConflictedPageView): Piece[] {
  if (!page.segments) return resultPieces(page);
  const state = new Map(page.regions.map((r) => [r.id, r.resolution?.kind ?? 'unresolved'] as const));
  const out: Piece[] = [];
  for (const s of page.segments) {
    if (s.kind === 'clean') out.push({ kind: 'clean', text: s.text });
    else out.push({ kind: 'region', id: s.regionId, state: state.get(s.regionId) ?? 'unresolved', parts: [] });
  }
  return out;
}

/** Lines a region occupies in the result as the board numbers them: an open region counts as one line (`t0`). */
export function regionLineCount(piece: RegionPiece): number {
  if (piece.state === 'unresolved') return 1;
  return piece.parts.reduce((n, p) => n + linesOf(p.text).length, 0);
}

function pieceLines(p: Piece): number {
  return p.kind === 'clean' ? nl(p.text) : regionLineCount(p);
}

// ------------------------------------------------------------------------------------------------- context rows

export type ContextRow = { readonly kind: 'line'; readonly no: number; readonly text: string } | { readonly kind: 'fold'; readonly count: number };

export interface FoldInfo {
  readonly fromLine: number;
  readonly toLine: number;
  /** Conflicts inside the folded lines. */
  readonly regions: readonly { readonly index: number; readonly resolved: boolean; readonly label: string | null }[];
}

export interface ConflictContext {
  /** 1-based result line where the region starts. */
  readonly regionStart: number;
  readonly top: FoldInfo | null;
  /** Lines between the section heading and the region (continuation lines folded). */
  readonly before: readonly ContextRow[];
  /** The block after the region in the result (renumbered by the service) and in the panes (original). */
  readonly afterResult: readonly ContextRow[];
  readonly afterPane: readonly string[];
  readonly bottom: FoldInfo | null;
}

const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const FENCE = /^\s*(`{3,}|~{3,})/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])(\s+)/;
/** How far up the section heading may be before the context starts at a fixed number of lines instead. */
const MAX_BEFORE = 12;
const NO_HEADING_BEFORE = 4;
const MAX_AFTER = 4;

/**
 * Which lines of a context block are continuation (indented lines, fenced code, and blank lines that lead into
 * them): the board folds them ("6 unchanged lines") so a list item shows only its first paragraph.
 */
export function continuationMask(lines: readonly string[]): boolean[] {
  const mask = lines.map(() => false);
  let fence: string | null = null;
  lines.forEach((line, i) => {
    const f = FENCE.exec(line);
    if (fence !== null) {
      mask[i] = true;
      if (f && f[1]!.startsWith(fence[0]!) && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null;
      return;
    }
    if (f) {
      fence = f[1]!;
      mask[i] = true;
      return;
    }
    if (/^(?: {2,}|\t)\S/.test(line)) mask[i] = true;
  });
  // Blank lines directly before a continuation line join its fold.
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.trim() === '' && i + 1 < lines.length && mask[i + 1]) mask[i] = true;
  return mask;
}

/** Context rows for consecutive lines starting at `firstNo`, with continuation runs folded. */
export function foldRows(lines: readonly string[], firstNo: number): ContextRow[] {
  const mask = continuationMask(lines);
  const rows: ContextRow[] = [];
  lines.forEach((text, i) => {
    if (!mask[i]) {
      rows.push({ kind: 'line', no: firstNo + i, text });
      return;
    }
    const last = rows[rows.length - 1];
    if (last?.kind === 'fold') rows[rows.length - 1] = { kind: 'fold', count: last.count + 1 };
    else rows.push({ kind: 'fold', count: 1 });
  });
  return rows;
}

/** Index of the first context line before a region: the nearest section heading, else the last few lines. */
export function contextStart(lines: readonly string[]): number {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - MAX_BEFORE); i--) if (HEADING.test(lines[i]!)) return i;
  return Math.max(0, lines.length - NO_HEADING_BEFORE);
}

/** Number of lines after a region that belong to its following block (leading blank lines included). */
export function afterLength(lines: readonly string[]): number {
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  let taken = 0;
  while (i < lines.length && taken < MAX_AFTER) {
    const line = lines[i]!;
    if (line.trim() === '' || HEADING.test(line)) break;
    i++;
    taken++;
  }
  return taken === 0 ? 0 : i;
}

/**
 * Display renumbering of the list after an open region (Merge.md "Renumbering": unresolved → `2.` / `3.`): the
 * region holds nothing yet, so the items after it count on from the last item before it.
 */
export function shiftNumbering(lines: readonly string[], shift: number): string[] {
  if (shift === 0) return [...lines];
  let active = true;
  return lines.map((line) => {
    const m = ORDERED.exec(line);
    if (!active || !m) {
      if (!m && line.trim() !== '' && !/^\s/.test(line)) active = false;
      return line;
    }
    const n = Number(m[2]) + shift;
    if (n < 0) return line;
    return `${m[1]}${n}${m[3]}${m[4]}${line.slice(m[0].length)}`;
  });
}

/** How many ordered list items a Markdown text starts (board: lines matching `/^\d+\.\s/`). */
export function numberedItems(text: string): number {
  return linesOf(text).filter((l) => ORDERED.test(l)).length;
}

/** The shift that makes an open region's following list continue the numbering before it. */
export function openRegionShift(mine: string, afterLines: readonly string[]): number {
  const count = numberedItems(mine);
  if (count === 0) return 0;
  const first = afterLines.find((l) => l.trim() !== '');
  const m = first ? ORDERED.exec(first) : null;
  const items = linesOf(mine)
    .map((l) => ORDERED.exec(l))
    .filter((x): x is RegExpExecArray => x !== null);
  const last = items[items.length - 1];
  if (!m || !last || Number(m[2]) !== Number(last[2]) + 1) return 0;
  return -count;
}

function regionInfo(page: ConflictedPageView, pieces: readonly Piece[]) {
  const byId = new Map(page.regions.map((r) => [r.id, r]));
  return pieces
    .filter((p): p is RegionPiece => p.kind === 'region')
    .map((p) => {
      const r = byId.get(p.id);
      return { id: p.id, index: r?.index ?? 0, resolved: p.state !== 'unresolved', label: r?.summaryLabel ?? r?.contextHeading ?? null };
    });
}

/** Context around one region (result line numbers, folds, the blocks before and after). */
export function conflictContext(page: ConflictedPageView, regionId: string): ConflictContext | null {
  const pieces = resultPieces(page);
  const k = pieces.findIndex((p) => p.kind === 'region' && p.id === regionId);
  if (k < 0) return null;
  const region = pieces[k] as RegionPiece;
  const regionStart = 1 + pieces.slice(0, k).reduce((n, p) => n + pieceLines(p), 0);
  const regions = regionInfo(page, pieces);

  const prev = pieces[k - 1];
  const beforeLines = prev?.kind === 'clean' ? linesOf(prev.text) : [];
  const start = contextStart(beforeLines);
  const firstBefore = regionStart - beforeLines.length + start;
  const topRegions = regions.filter((r) => pieces.findIndex((p) => p.kind === 'region' && p.id === r.id) < k - 1);
  const top: FoldInfo | null =
    firstBefore > 1 ? { fromLine: 1, toLine: firstBefore - 1, regions: topRegions.map(({ index, resolved, label }) => ({ index, resolved, label })) } : null;
  const before = foldRows(beforeLines.slice(start), firstBefore);

  const next = pieces[k + 1];
  const afterAll = next?.kind === 'clean' ? linesOf(next.text) : [];
  const take = afterLength(afterAll);
  const firstAfter = regionStart + regionLineCount(region);
  let afterText = afterAll.slice(0, take);
  if (region.state === 'unresolved') {
    const mine = page.regions.find((r) => r.id === regionId)?.mine ?? '';
    afterText = shiftNumbering(afterText, openRegionShift(mine, afterText));
  }
  const afterResult = foldRows(afterText, firstAfter);

  const panes = panePieces(page);
  const pk = panes.findIndex((p) => p.kind === 'region' && p.id === regionId);
  const paneNext = panes[pk + 1];
  const paneAfterAll = paneNext?.kind === 'clean' ? linesOf(paneNext.text) : afterAll;
  const afterPane = paneAfterAll.slice(0, afterLength(paneAfterAll));

  const tail = pieces[pieces.length - 1];
  const partial = tail?.kind === 'clean' && tail.text !== '' && !tail.text.endsWith('\n') ? 1 : 0;
  const total = pieces.reduce((n, p) => n + pieceLines(p), 0) + partial;
  const lastShown = firstAfter + take - 1;
  const laterRegions = regions.filter((r) => pieces.findIndex((p) => p.kind === 'region' && p.id === r.id) > k);
  const bottom: FoldInfo | null =
    total > lastShown
      ? { fromLine: lastShown + 1, toLine: total, regions: laterRegions.map(({ index, resolved, label }) => ({ index, resolved, label })) }
      : null;
  return { regionStart, top, before, afterResult, afterPane, bottom };
}

// ------------------------------------------------------------------------------------------------- copy

/**
 * The words of the conflict view ({@link ConflictWords}): the Merge screen's (git branches, "conflict", {@link mergeWords})
 * or the "Two versions" window's, for a page whose file changed on disk while it was edited ({@link diskWords}, D-37:
 * "overlap", "yours" and "on disk", so it never reads like a git merge).
 */
export interface ConflictWords {
  /** What is decided, lower case: "conflict" / "conflicts". */
  readonly one: string;
  readonly many: string;
  /** A decided one: "resolved". */
  readonly done: string;
  readonly mine: SideWords;
  readonly theirs: SideWords;
  /** The Result bar's note on the rest of the page. */
  readonly elsewhere: string;
  /** The summary of a `theirs` resolution: "kept the version from main". */
  readonly keptTheirs: string;
}

export interface SideWords {
  /** Pane title: "Mine". */
  readonly name: string;
  /** Mono label after the title (the branch); `''`: none. */
  readonly label: string;
  /** Right end of the pane bar: "The branch you're on". */
  readonly detail: string;
  /** The tick: "Use mine". */
  readonly use: string;
  /** The version box's name after the region's: "Conflict 2, mine version". */
  readonly version: string;
}

/** The counting words alone (fold bars, chip). */
export type CountWords = Pick<ConflictWords, 'one' | 'many' | 'done'>;
const GIT_COUNT: CountWords = { one: 'conflict', many: 'conflicts', done: 'resolved' };

/** The Merge screen's words (Merge.md): Mine and Theirs with their branches. */
export function mergeWords(page: Pick<ConflictedPageView, 'mineLabel' | 'theirsLabel'>): ConflictWords {
  return {
    ...GIT_COUNT,
    mine: { name: 'Mine', label: page.mineLabel, detail: "The branch you're on", use: 'Use mine', version: 'mine version' },
    theirs: { name: 'Theirs', label: page.theirsLabel, detail: 'Incoming', use: 'Use theirs', version: 'theirs version' },
    elsewhere: 'Everything else on this page merged on its own.',
    keptTheirs: `kept the version from ${page.theirsLabel}`,
  };
}

/**
 * The "Two versions" window's words (D-37): the user's version and the file's on disk, never branches. `round` 2 and up:
 * the version the user chose met a newer change on disk.
 */
export function diskWords(round: number): ConflictWords {
  const again = round > 1;
  return {
    one: 'overlap',
    many: 'overlaps',
    done: 'decided',
    mine: { name: 'Yours', label: '', detail: again ? 'The version you chose' : 'Your edits, not saved yet', use: 'Use yours', version: 'your version' },
    theirs: {
      name: 'On disk',
      label: '',
      detail: again ? 'Changed again meanwhile' : 'Changed by another program',
      use: 'Use disk version',
      version: 'version on disk',
    },
    elsewhere: 'Everything else from both versions is combined.',
    keptTheirs: 'kept the version on disk',
  };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const listJoin = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/** "conflict 1 already resolved", "conflicts 2 and 3 need a decision" (fold bars). */
export function foldConflictPhrase(regions: FoldInfo['regions'], w: CountWords = GIT_COUNT): string {
  const done = regions.filter((r) => r.resolved).map((r) => String(r.index));
  const open = regions.filter((r) => !r.resolved).map((r) => String(r.index));
  const parts: string[] = [];
  if (done.length) parts.push(`${done.length === 1 ? w.one : w.many} ${listJoin(done)} already ${w.done}`);
  if (open.length) parts.push(`${open.length === 1 ? w.one : w.many} ${listJoin(open)} ${open.length === 1 ? 'needs' : 'need'} a decision`);
  return parts.join(', ');
}

/** Source fold row label: "Lines 1–33 · conflict 1 already resolved" (en dash). */
export function sourceFoldLabel(fold: FoldInfo, w: CountWords = GIT_COUNT): string {
  const lines = fold.fromLine === fold.toLine ? `Line ${fold.fromLine}` : `Lines ${fold.fromLine}–${fold.toLine}`;
  const phrase = foldConflictPhrase(fold.regions, w);
  return phrase ? `${lines} · ${phrase}` : lines;
}

/** Rendered fold bar label: "Intro and warning · conflict 1 already resolved". */
export function renderedFoldLabel(fold: FoldInfo, w: CountWords = GIT_COUNT): string {
  const labels = [...new Set(fold.regions.map((r) => r.label).filter((l): l is string => !!l))];
  const head = labels.length ? listJoin(labels) : fold.fromLine === fold.toLine ? `Line ${fold.fromLine}` : `Lines ${fold.fromLine}–${fold.toLine}`;
  const phrase = foldConflictPhrase(fold.regions, w);
  return phrase ? `${head} · ${phrase}` : head;
}

/** "6 unchanged lines" / "1 unchanged line". */
export function unchangedLines(count: number): string {
  return plural(count, 'unchanged line');
}

/** Merge board `SUMMARY`: "kept yours", "kept the version from main", "kept both, yours first", "your own text". */
export function summaryOf(r: Resolution, theirsLabel: string): string {
  return summaryIn(r, `kept the version from ${theirsLabel}`);
}

/** {@link summaryOf} in the view's words (`keptTheirs`: "kept the version on disk" in the Two versions window). */
export function summaryIn(r: Resolution, keptTheirs: string): string {
  switch (r.kind) {
    case 'mine':
      return 'kept yours';
    case 'theirs':
      return keptTheirs;
    case 'both':
      return r.order === 'mine-first' ? 'kept both, yours first' : 'kept both, theirs first';
    case 'edited':
      return 'your own text';
  }
}

/** Result header status (`resultStatus` / `resultFg`). */
export function resultStatus(
  index: number,
  r: Resolution | null,
  editing: boolean,
  w: Pick<ConflictWords, 'one' | 'done' | 'keptTheirs'>,
): { readonly text: string; readonly tone: 'muted' | 'success' | 'danger' } {
  if (editing) return { text: `Editing ${w.one} ${index}`, tone: 'muted' };
  if (r) return { text: `${cap(w.one)} ${index} ${w.done} · ${summaryIn(r, w.keptTheirs)}`, tone: 'success' };
  return { text: `${cap(w.one)} ${index} needs a decision`, tone: 'danger' };
}

/** Header chip: "1 of 2 conflicts left" / "All conflicts resolved". */
export function pageChip(total: number, resolved: number, w: CountWords = GIT_COUNT): { readonly text: string; readonly tone: 'danger' | 'success' } {
  const left = total - resolved;
  return left > 0 ? { text: `${left} of ${total} ${total === 1 ? w.one : w.many} left`, tone: 'danger' } : { text: `All ${w.many} ${w.done}`, tone: 'success' };
}

/** "Conflict 2" in the view's words. */
export function regionName(w: Pick<ConflictWords, 'one'>, index: number): string {
  return `${cap(w.one)} ${index}`;
}

/**
 * What the session is called (FR-GIT-14): a merge; a pull that stopped at one of the user's commits (GitEdit's own pull
 * with the rebase strategy); a rebase another tool started. `Merging` / `Pulling` / `Rebasing` for the status bar.
 */
export function sessionWords(session: Pick<MergeSessionView, 'kind' | 'startedElsewhere'>): {
  readonly noun: 'merge' | 'pull' | 'rebase';
  readonly ing: 'Merging' | 'Pulling' | 'Rebasing';
} {
  if (session.kind !== 'rebase') return { noun: 'merge', ing: 'Merging' };
  return session.startedElsewhere ? { noun: 'rebase', ing: 'Rebasing' } : { noun: 'pull', ing: 'Pulling' };
}

type OperationView = NonNullable<GitStateView['operation']>;

/** The noun of the operation in the git state: `merge`, `pull` (a rebase GitEdit's pull left behind), `rebase`, … */
export function operationNoun(op: Pick<OperationView, 'kind' | 'startedByGitEdit'>): string {
  return op.kind === 'rebase' && op.startedByGitEdit ? 'pull' : op.kind;
}

/**
 * Finish form hint: "Resolve 2 more conflicts to finish." / "Ready. Finishing creates the merge commit." A rebase:
 * "Ready. Finishing puts your commit on top of origin/main."
 */
export function finishHint(left: number, session?: Pick<MergeSessionView, 'kind' | 'from'>): { readonly text: string; readonly ready: boolean } {
  if (left > 0) return { text: `Resolve ${left} more conflict${left === 1 ? '' : 's'} to finish.`, ready: false };
  return session?.kind === 'rebase'
    ? { text: `Ready. Finishing puts your commit on top of ${session.from}.`, ready: true }
    : { text: 'Ready. Finishing creates the merge commit.', ready: true };
}

/** A rebase's note in place of the message field: "Your commits go on top of origin/main one at a time (1 of 2). …" */
export function rebaseNote(session: Pick<MergeSessionView, 'from' | 'step' | 'message'>): string {
  const step = session.step && session.step.total > 1 ? ` one at a time (${session.step.current} of ${session.step.total})` : '';
  const subject = session.message.split('\n')[0]?.trim();
  return `Your commits go on top of ${session.from}${step}. ${subject ? `This one is “${subject}”; it keeps its message.` : 'Each keeps its message.'}`;
}

/**
 * "Your 4 uncommitted changes" (null when nothing was set aside). Edits are on disk as they are made (D-36), so the
 * uncommitted changes are all the work there is.
 */
export function workPhrase(w: { readonly uncommittedChanges: number }): { readonly text: string; readonly plural: boolean } | null {
  if (w.uncommittedChanges <= 0) return null;
  return { text: `Your ${plural(w.uncommittedChanges, 'uncommitted change')}`, plural: w.uncommittedChanges > 1 };
}

/** The Cancel tooltip's bullets (Merge.md §6). */
export function cancelBullets(session: Pick<MergeSessionView, 'into' | 'setAside' | 'startedElsewhere'>): string[] {
  const out = [`${session.into} goes back to how it was before you started.`, 'Your conflict decisions so far are discarded.'];
  const work = session.startedElsewhere ? null : workPhrase(session.setAside);
  if (work) out.push(`${work.text} ${work.plural ? 'are' : 'is'} put back.`);
  out.push('Nothing is committed or pushed.');
  return out;
}

/** Copy for a removed region (edited to nothing): list steps say "This step is removed." (board). */
export function removedCopy(region: Pick<PageRegion, 'mine' | 'theirs'>): string {
  return numberedItems(region.mine) > 0 || /^\s*[-*+]\s/.test(region.mine) ? 'This step is removed.' : 'This part is removed.';
}

// ------------------------------------------------------------------------------------------------- ticks

/** Whether a version's checkbox is ticked (`useMine` / `useTheirs`); an own edit unticks both. */
export function isTicked(r: Resolution | null, side: 'mine' | 'theirs'): boolean {
  return r?.kind === 'both' || r?.kind === side;
}

/** Board `pick(m, t)`: tick one or both versions; both keeps yours first; unticking both leaves the conflict open. */
export function toggleSide(r: Resolution | null, side: 'mine' | 'theirs'): Resolution | null {
  const m = side === 'mine' ? !isTicked(r, 'mine') : isTicked(r, 'mine');
  const t = side === 'theirs' ? !isTicked(r, 'theirs') : isTicked(r, 'theirs');
  if (m && t) return { kind: 'both', order: r?.kind === 'both' ? r.order : 'mine-first' };
  return m ? { kind: 'mine' } : t ? { kind: 'theirs' } : null;
}

/** Board `startEdit`: the current result of the region, or both versions (yours first, numbering continued). */
export function editDraft(region: Pick<PageRegion, 'id' | 'mine' | 'theirs' | 'resolution'>, pieces: readonly Piece[]): string {
  const r = region.resolution;
  if (r?.kind === 'edited') return r.text;
  const piece = pieces.find((p): p is RegionPiece => p.kind === 'region' && p.id === region.id);
  if (r && piece && piece.parts.length) return piece.parts.map((p) => p.text).join('\n');
  if (r?.kind === 'theirs') return region.theirs;
  if (r?.kind === 'mine') return region.mine;
  const mineItems = linesOf(region.mine)
    .map((l) => ORDERED.exec(l))
    .filter((x): x is RegExpExecArray => x !== null);
  const last = mineItems[mineItems.length - 1];
  const firstTheirs = linesOf(region.theirs)
    .map((l) => ORDERED.exec(l))
    .find((x) => x !== null);
  const shift = last && firstTheirs ? Number(last[2]) + 1 - Number(firstTheirs[2]) : 0;
  const theirs = shift > 0 ? shiftNumbering(linesOf(region.theirs), shift).join('\n') : region.theirs;
  return `${region.mine}\n${theirs}`;
}

// ------------------------------------------------------------------------------------------------- navigation

export interface ConflictPointer {
  readonly path: string;
  readonly regionId: string | null;
  /** Where to land on a page whose regions are not loaded yet. */
  readonly land: 'first' | 'last' | 'auto';
}

/** The region to show on a page: the pointer's, else the first open one ("auto"), else the first or last. */
export function pickRegion(page: Pick<ConflictedPageView, 'regions'>, pointer: Pick<ConflictPointer, 'regionId' | 'land'>): PageRegion | null {
  const regions = page.regions;
  const exact = pointer.regionId ? regions.find((r) => r.id === pointer.regionId) : undefined;
  if (exact) return exact;
  if (pointer.land === 'last') return regions[regions.length - 1] ?? null;
  if (pointer.land === 'auto') return regions.find((r) => !r.resolution) ?? regions[0] ?? null;
  return regions[0] ?? null;
}

/** Previous/next conflict: within the page, then across the conflicted pages. `null` at either end. */
export function stepConflict(
  pages: readonly { readonly path: string }[],
  page: Pick<ConflictedPageView, 'path' | 'regions'>,
  regionId: string,
  delta: -1 | 1,
): ConflictPointer | null {
  const i = page.regions.findIndex((r) => r.id === regionId);
  const target = page.regions[i + delta];
  if (i >= 0 && target) return { path: page.path, regionId: target.id, land: 'auto' };
  const pi = pages.findIndex((p) => p.path === page.path);
  const other = pi >= 0 ? pages[pi + delta] : undefined;
  return other ? { path: other.path, regionId: null, land: delta > 0 ? 'first' : 'last' } : null;
}

/**
 * The conflict the screen opens first: the route's, else the first page with open conflicts, then the first open
 * whole-file conflict (assets), else the first.
 */
export function initialPage(session: Pick<MergeSessionView, 'conflictedPages' | 'binaryConflicts'>, preferred?: string): string | null {
  const pages = session.conflictedPages;
  const files = session.binaryConflicts;
  if (preferred && (pages.some((p) => p.path === preferred) || files.some((f) => f.path === preferred))) return preferred;
  return pages.find((p) => p.resolved < p.total)?.path ?? files.find((f) => f.resolution === null)?.path ?? pages[0]?.path ?? files[0]?.path ?? null;
}

/** "Keep mine" / "Use theirs" / "Deleted" copy of one side of a whole-file conflict (assets, deleted pages). */
export function fileSideCopy(side: 'mine' | 'theirs', exists: boolean, branch: string): { readonly action: string; readonly hint: `Press to ${string}` } {
  if (side === 'mine')
    return exists
      ? { action: 'Keep mine', hint: `Press to keep the version from ${branch}` }
      : { action: 'Keep it deleted', hint: `Press to keep the file deleted, as on ${branch}` };
  return exists
    ? { action: 'Use theirs', hint: `Press to use the version from ${branch}` }
    : { action: 'Delete it', hint: `Press to delete the file, as on ${branch}` };
}

/** Result status of a whole-file conflict. */
export function fileStatus(resolution: 'mine' | 'theirs' | null, into: string, from: string): { readonly text: string; readonly tone: 'success' | 'danger' } {
  if (resolution === 'mine') return { text: `Resolved · keeps the version from ${into}`, tone: 'success' };
  if (resolution === 'theirs') return { text: `Resolved · uses the version from ${from}`, tone: 'success' };
  return { text: 'Choose which version to keep', tone: 'danger' };
}
