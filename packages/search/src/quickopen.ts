/**
 * Quick open matcher (FR-LINK-01) and link picker search (FR-EDIT-10) over page titles, paths and headings, built on
 * `fuzzysort` 4 (IMPLEMENTATION 3.8 "Quick open"). Semantics follow design-specs/QuickOpen.md §4.2 with fuzzysort
 * scoring instead of the board's toy scorer:
 *
 * - Empty query: "Recent pages" (up to 4, most recent first), no headings.
 * - `#…`: headings only. `#` alone lists the headings of the current page first (document order), then of recent
 *   pages, then the rest of the corpus.
 * - Pages match on the title or the path (relative to the docs root). The title wins: a page whose title matches is
 *   highlighted on the title; a path-only match shows the plain title (`matched: 'path'`, `pathHighlight` is set).
 * - Ranking: fuzzysort score, title over path (path scores are weighted 0.75), boosts for exact, prefix and
 *   word-start matches, recency (`recordVisit` / `recentPaths`) and the current page's folder; headings get a boost
 *   when they are in the current page or a recent page.
 * - "Create page": offered only when nothing matches a non-empty, non-heading query (the board also shows it for
 *   `#zz`; the spec proposes hiding it in headings mode, which we do).
 * - Limits: 5 pages, 4 headings, 4 recent pages by default; queries are cut at 128 characters.
 *
 * Performance (NFR-02): fuzzysort snapshots plus a small delta list for incremental updates; the top candidates are
 * re-scored with the boosts above. See `test/bench.test.ts` for the measured numbers.
 */
import fuzzysort from 'fuzzysort';
import type { Prepared, Result, SnapshotKey, SnapshotKeys } from 'fuzzysort';
import { highlightRanges, type HighlightRange } from './highlight';

// --- public types ------------------------------------------------------------------------------------------------

export interface QuickOpenItem {
  readonly kind: 'page' | 'heading';
  /** Page title or heading text. */
  readonly title: string;
  /** Repo-relative page path (for headings: the page containing it). */
  readonly path: string;
  readonly anchor?: string;
  readonly level?: number;
  /** Headings: title of the containing page ("in Deploy to production"). */
  readonly pageTitle?: string;
}

/** A heading of a page, as the link index extracts it (text, github-slugger anchor, level). */
export interface QuickOpenHeadingEntry {
  readonly text: string;
  readonly anchor: string;
  readonly level: number;
}

/** One page as the workspace tree (title, FR-TREE-03) and the link index (headings) describe it. */
export interface QuickOpenPageEntry {
  readonly path: string;
  readonly title: string;
  /** In document order. A level-1 heading equal to the title is skipped (it duplicates the page result). */
  readonly headings?: readonly QuickOpenHeadingEntry[];
}

export interface QuickOpenPatch {
  /** Pages to add or replace (replacing a page also replaces all of its headings). */
  readonly upsert?: readonly QuickOpenPageEntry[];
  /** Paths of pages to remove (with their headings). */
  readonly remove?: readonly string[];
  /** Moves that keep the recent-pages history (applied to the recent list; pages still need upsert/remove). */
  readonly renames?: readonly { readonly from: string; readonly to: string }[];
}

export interface QuickOpenMatch {
  readonly item: QuickOpenItem;
  /** Final ranking score (fuzzysort score plus boosts). Higher is better; 0 for recent pages and `#` listings. */
  readonly score: number;
  /** Indices into `item.title` to render bold (`#0A0A0A`, 700). Empty for path-only matches and recent pages. */
  readonly highlight: readonly number[];
  /** `highlight` as merged half-open ranges into `item.title`. */
  readonly ranges: readonly HighlightRange[];
  /** Pages: indices into `item.path` matched by the query (the link picker may highlight the path). */
  readonly pathHighlight: readonly number[];
  readonly matched: 'title' | 'path' | 'none';
}

export interface QuickOpenCreate {
  /** The typed query, trimmed, in its original case: the new page's title ("Rollout plan"). */
  readonly title: string;
  /** Repo-relative folder the page is created in (the current page's folder, else the docs root). */
  readonly folder: string;
  /** Folder label relative to the docs root with a trailing slash ("guides/"). */
  readonly label: string;
}

export interface QuickOpenResults {
  /** The raw query as typed. */
  readonly query: string;
  readonly mode: 'recent' | 'search' | 'headings';
  readonly pages: readonly QuickOpenMatch[];
  readonly headings: readonly QuickOpenMatch[];
  /** Rows shown (`pages.length + headings.length`), the footer's "{n} results". */
  readonly total: number;
  /** Where "Create page" would create a page, always computed. */
  readonly createTarget: { readonly folder: string; readonly label: string };
  /** Set when the no-results block offers "Create page “{title}” in {label}" (QuickOpen.md §4.2 step 6). */
  readonly create: QuickOpenCreate | null;
}

export interface QuickOpenSearchOptions {
  /** Default 5. */
  pageLimit?: number;
  /** Default 4. `0` disables heading search. */
  headingLimit?: number;
  /** Rows in "Recent pages" for an empty query. Default 4. */
  recentLimit?: number;
  /** Most recent first; overrides the history recorded with `recordVisit`. */
  recentPaths?: readonly string[];
  /** The open page: boosts its folder and its headings, lists its headings for `#`, decides the create target. */
  currentPage?: string | null;
}

export interface QuickOpenIndexOptions {
  /** Docs root (repo-relative, `''` = repository root). Paths are matched relative to it; create labels too. */
  readonly root?: string;
  /** Minimum fuzzysort score (0..1) for a match. Default 0.25 (keeps the board's loose matches such as "tst"). */
  readonly threshold?: number;
  /** Length of the visit history kept by `recordVisit`. Default 50. */
  readonly maxRecent?: number;
}

export interface QuickOpenIndex {
  /** Replaces the corpus with flat items (pages + headings). Headings attach to the page with the same path. */
  setItems(items: readonly QuickOpenItem[]): void;
  /** Replaces the corpus with pages and their headings (workspace tree + link index). */
  setPages(pages: readonly QuickOpenPageEntry[]): void;
  /** Incremental update (watch pipeline, saves, renames). Cheap: changes go to a delta list until compaction. */
  update(patch: QuickOpenPatch): void;
  /** Records that a page was opened (moves it to the front of the recent list). */
  recordVisit(path: string): void;
  /** Restores a persisted visit history (most recent first), e.g. from `repo/<RepoId>/recent-pages`. */
  setRecentPaths(paths: readonly string[]): void;
  /** The visit history, most recent first (persist it with the per-repo user state). */
  recentPaths(): readonly string[];
  /** Runs a query (`#` prefix = headings only). Synchronous; well under one frame for 5,000 pages. */
  search(raw: string, o?: QuickOpenSearchOptions): QuickOpenResults;
  readonly size: { readonly pages: number; readonly headings: number };
}

export interface ParsedQuery {
  readonly headingsOnly: boolean;
  /** Trimmed, lower-cased query without the `#`. */
  readonly q: string;
  /** Trimmed query without the `#`, original case (the "Create page" title). */
  readonly text: string;
}

/** Splits a raw query into the `#` headings flag and the trimmed query (QuickOpen.md §4.2 step 1). */
export function parseQuickOpenQuery(raw: string): ParsedQuery {
  const headingsOnly = raw.startsWith('#');
  const text = (headingsOnly ? raw.slice(1) : raw).trim();
  return { headingsOnly, q: text.toLowerCase(), text };
}

// --- tuning ------------------------------------------------------------------------------------------------------

export const QUICK_OPEN_DEFAULTS = {
  pageLimit: 5,
  headingLimit: 4,
  recentLimit: 4,
  threshold: 0.25,
  maxRecent: 50,
  maxQueryLength: 128,
} as const;

const PATH_WEIGHT = 0.75;
const SPLIT_WEIGHT = 0.7;
const EXACT_BONUS = 0.5;
const PREFIX_BONUS = 0.2;
const WORD_START_BONUS = 0.1;
const STEM_PREFIX_BONUS = 0.15;
const PATH_PREFIX_BONUS = 0.1;
const PATH_WORD_START_BONUS = 0.05;
const RECENT_BONUS = 0.15;
const RECENT_WINDOW = 20;
const SAME_FOLDER_BONUS = 0.05;
const HEADING_CURRENT_PAGE_BONUS = 0.12;
const HEADING_RECENT_BONUS = 0.06;
const HEADING_SAME_FOLDER_BONUS = 0.02;
const HEADING_LEVEL_BONUS = [0, 0.04, 0.04, 0.02, 0, 0, 0] as const;
/** Snapshot candidates re-scored per query: `max(limit * 8, MIN_CANDIDATES)`. */
const MIN_CANDIDATES = 40;
/** Same-folder pages evaluated explicitly (beyond the candidates) when the folder is at most this big. */
const MAX_FOLDER_EXTRAS = 200;
/** Heading occurrences evaluated per query (common texts like "Overview" can occur thousands of times). */
const MAX_HEADING_ROWS = 2000;
/** Rebuild the snapshot when the delta list or the number of dead rows grows beyond this. */
const MAX_DELTA = 256;

// --- internal model ----------------------------------------------------------------------------------------------

interface PageRow {
  readonly path: string;
  readonly title: string;
  /** Path relative to the docs root (what the query matches). */
  readonly rel: string;
  /** `path.length - rel.length`: offset of `rel` inside `path`. */
  readonly relOffset: number;
  readonly folder: string;
  readonly titleFold: string;
  readonly relFold: string;
  readonly stemFold: string;
  readonly seq: number;
  headings: HeadingRow[];
  alive: boolean;
  inSnapshot: boolean;
  titleP: Prepared | undefined;
  relP: Prepared | undefined;
}

interface HeadingRow {
  readonly page: PageRow;
  readonly text: string;
  readonly anchor: string;
  readonly level: number;
  readonly order: number;
}

interface HeadingGroup {
  readonly text: string;
  readonly fold: string;
  rows: HeadingRow[];
  inSnapshot: boolean;
  prepared: Prepared | undefined;
}

interface Scored {
  readonly score: number;
  readonly highlight: readonly number[];
  readonly pathHighlight: readonly number[];
  readonly matched: 'title' | 'path' | 'none';
}

interface Context {
  readonly recentRank: ReadonlyMap<string, number>;
  readonly currentPage: string | null;
  readonly currentFolder: string | null;
}

// --- implementation ----------------------------------------------------------------------------------------------

/** Creates an empty quick-open index. Feed it with `setPages` (or `setItems`), keep it fresh with `update`. */
export function createQuickOpenIndex(options: QuickOpenIndexOptions = {}): QuickOpenIndex {
  return new QuickOpenIndexImpl(options);
}

class QuickOpenIndexImpl implements QuickOpenIndex {
  readonly #root: string;
  readonly #threshold: number;
  readonly #maxRecent: number;

  #pages = new Map<string, PageRow>();
  #seq = 0;
  #pageSnapRows: PageRow[] = [];
  #titleSnap: SnapshotKey<PageRow> | null = null;
  #relSnap: SnapshotKey<PageRow> | null = null;
  /** Multi-key snapshot for split queries, built on first use. */
  #keysSnap: SnapshotKeys<PageRow> | null = null;
  #pageDelta: PageRow[] = [];
  #deadPages = 0;
  #folders = new Map<string, Set<PageRow>>();

  #groups = new Map<string, HeadingGroup>();
  #groupSnap: SnapshotKey<HeadingGroup> | null = null;
  #groupDelta: HeadingGroup[] = [];
  #emptyGroups = 0;
  #headingCount = 0;

  #recent: string[] = [];

  constructor(options: QuickOpenIndexOptions) {
    this.#root = trimSlashes(options.root ?? '');
    this.#threshold = options.threshold ?? QUICK_OPEN_DEFAULTS.threshold;
    this.#maxRecent = Math.max(1, options.maxRecent ?? QUICK_OPEN_DEFAULTS.maxRecent);
  }

  get size(): { pages: number; headings: number } {
    return { pages: this.#pages.size, headings: this.#headingCount };
  }

  setItems(items: readonly QuickOpenItem[]): void {
    const pages = new Map<string, { path: string; title: string; headings: QuickOpenHeadingEntry[] }>();
    const page = (path: string, title: string) => {
      let p = pages.get(path);
      if (!p) pages.set(path, (p = { path, title, headings: [] }));
      return p;
    };
    for (const it of items) if (it.kind === 'page') page(it.path, it.title).title = it.title;
    for (const it of items) {
      if (it.kind !== 'heading') continue;
      page(it.path, it.pageTitle ?? it.path).headings.push({ text: it.title, anchor: it.anchor ?? '', level: it.level ?? 2 });
    }
    this.setPages([...pages.values()]);
  }

  setPages(pages: readonly QuickOpenPageEntry[]): void {
    this.#pages = new Map();
    this.#folders = new Map();
    this.#groups = new Map();
    this.#headingCount = 0;
    this.#seq = 0;
    for (const entry of pages) {
      const old = this.#pages.get(entry.path);
      if (old) this.#detach(old);
      this.#attach(this.#makeRow(entry, old?.seq));
    }
    this.#rebuildPages();
    this.#rebuildGroups();
  }

  update(patch: QuickOpenPatch): void {
    for (const path of patch.remove ?? []) {
      const old = this.#pages.get(path);
      if (old) this.#detach(old);
    }
    for (const entry of patch.upsert ?? []) {
      const old = this.#pages.get(entry.path);
      if (old) this.#detach(old);
      const row = this.#makeRow(entry, old?.seq);
      this.#attach(row);
      this.#pageDelta.push(row);
    }
    for (const { from, to } of patch.renames ?? []) {
      const moved = (p: string) => (p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
      if (!this.#recent.some((p) => moved(p) !== p)) continue;
      this.#recent = [...new Set(this.#recent.map(moved))];
    }
    if (this.#pageDelta.length > MAX_DELTA || this.#deadPages > Math.max(MAX_DELTA, this.#pageSnapRows.length / 4)) this.#rebuildPages();
    if (this.#groupDelta.length > MAX_DELTA || this.#emptyGroups > MAX_DELTA) this.#rebuildGroups();
  }

  recordVisit(path: string): void {
    this.#recent = [path, ...this.#recent.filter((p) => p !== path)].slice(0, this.#maxRecent);
  }

  setRecentPaths(paths: readonly string[]): void {
    this.#recent = [...new Set(paths)].slice(0, this.#maxRecent);
  }

  recentPaths(): readonly string[] {
    return [...this.#recent];
  }

  search(raw: string, o: QuickOpenSearchOptions = {}): QuickOpenResults {
    const parsed = parseQuickOpenQuery(raw.length > QUICK_OPEN_DEFAULTS.maxQueryLength ? raw.slice(0, QUICK_OPEN_DEFAULTS.maxQueryLength) : raw);
    const pageLimit = clampLimit(o.pageLimit, QUICK_OPEN_DEFAULTS.pageLimit);
    const headingLimit = clampLimit(o.headingLimit, QUICK_OPEN_DEFAULTS.headingLimit);
    const recentLimit = clampLimit(o.recentLimit, QUICK_OPEN_DEFAULTS.recentLimit);
    const recent = o.recentPaths ?? this.#recent;
    const currentPage = o.currentPage ?? null;
    const ctx: Context = {
      recentRank: new Map(recent.slice(0, RECENT_WINDOW).map((p, i) => [p, i] as const)),
      currentPage,
      currentFolder: currentPage === null ? null : dirOf(currentPage),
    };
    const createTarget = this.#createTarget(currentPage);
    const done = (mode: QuickOpenResults['mode'], pages: QuickOpenMatch[], headings: QuickOpenMatch[], offerCreate: boolean): QuickOpenResults => {
      const total = pages.length + headings.length;
      const create = offerCreate && total === 0 ? { title: parsed.text, ...createTarget } : null;
      return { query: raw, mode, pages, headings, total, createTarget, create };
    };

    if (!parsed.q) {
      if (!parsed.headingsOnly) {
        const pages: QuickOpenMatch[] = [];
        for (const path of recent) {
          if (pages.length >= recentLimit) break;
          const row = this.#pages.get(path);
          if (row) pages.push(plainPage(row));
        }
        return done('recent', pages, [], false);
      }
      return done('headings', [], this.#listHeadings(ctx, headingLimit), false);
    }

    const q = parsed.q;
    const qFold = fold(q).replace(/\s+/g, ' ');
    const pages = parsed.headingsOnly || pageLimit === 0 ? [] : this.#searchPages(q, qFold, ctx, pageLimit);
    const headings = headingLimit === 0 ? [] : this.#searchHeadings(q, qFold, ctx, headingLimit);
    return done(parsed.headingsOnly ? 'headings' : 'search', pages, headings, !parsed.headingsOnly);
  }

  // --- pages -----------------------------------------------------------------------------------------------------

  #searchPages(q: string, qFold: string, ctx: Context, limit: number): QuickOpenMatch[] {
    const k = Math.max(limit * 8, MIN_CANDIDATES);
    const candidates = new Set<PageRow>();
    const add = (results: Iterable<{ readonly obj: PageRow }>) => {
      for (const r of results) if (r.obj.alive) candidates.add(r.obj);
    };
    const snapOpts = { limit: k + this.#deadPages, threshold: this.#threshold };
    const deltaOpts = { limit: k, threshold: this.#threshold };
    // Titles and paths are searched as two single-key snapshots: about half the cost of fuzzysort's multi-key mode.
    if (this.#titleSnap) add(fuzzysort.go(q, this.#titleSnap, snapOpts));
    if (this.#relSnap) add(fuzzysort.go(q, this.#relSnap, snapOpts));
    if (this.#pageDelta.length) {
      add(fuzzysort.go(q, this.#pageDelta, { key: titlePrepared, ...deltaOpts }));
      add(fuzzysort.go(q, this.#pageDelta, { key: relPrepared, ...deltaOpts }));
    }
    // Words split across title and path ("deploy guides") need the multi-key mode; only when the rest found little.
    if (q.includes(' ') && candidates.size < limit) {
      if (this.#pageSnapRows.length) add(fuzzysort.go(q, (this.#keysSnap ??= fuzzysort.snapshot(this.#pageSnapRows, { keys: ['title', 'rel'] })), snapOpts));
      if (this.#pageDelta.length) add(fuzzysort.go(q, this.#pageDelta, { keys: [titlePrepared, relPrepared], ...deltaOpts }));
    }
    // Context rows that may sit just outside the fuzzysort top-k but win after the boosts.
    for (const path of ctx.recentRank.keys()) {
      const row = this.#pages.get(path);
      if (row) candidates.add(row);
    }
    if (ctx.currentFolder !== null) {
      const sib = this.#folders.get(ctx.currentFolder);
      if (sib && sib.size <= MAX_FOLDER_EXTRAS) for (const row of sib) candidates.add(row);
    }

    const scored: { row: PageRow; s: Scored }[] = [];
    for (const row of candidates) {
      const s = this.#scorePage(row, q, qFold, ctx);
      if (s) scored.push({ row, s });
    }
    scored.sort((a, b) => b.s.score - a.s.score || a.row.seq - b.row.seq);
    return scored.slice(0, limit).map(({ row, s }) => ({
      item: { kind: 'page', title: row.title, path: row.path },
      score: s.score,
      highlight: s.highlight,
      ranges: highlightRanges(s.highlight, row.title),
      pathHighlight: s.pathHighlight,
      matched: s.matched,
    }));
  }

  #scorePage(row: PageRow, q: string, qFold: string, ctx: Context): Scored | null {
    const t = fuzzysort.single(q, (row.titleP ??= fuzzysort.prepare(row.title)));
    const p = fuzzysort.single(q, (row.relP ??= fuzzysort.prepare(row.rel)));
    const tOk = t !== null && t.score >= this.#threshold;
    const pOk = p !== null && p.score >= this.#threshold;
    const pathAdj = pOk ? PATH_WEIGHT * p.score + pathBonus(row, p.indexes, qFold) : Number.NEGATIVE_INFINITY;
    const pathHighlight = pOk ? p.indexes.map((i) => i + row.relOffset) : [];
    if (tOk) {
      // The title matches the whole query: it is highlighted and ranked on the better of title and path.
      const titleAdj = t.score + textBonus(row.title, row.titleFold, t.indexes, qFold);
      return { score: Math.max(titleAdj, pathAdj) + pageContextBonus(row, ctx, true), highlight: t.indexes, pathHighlight, matched: 'title' };
    }
    // Multi-word queries may split across title and path ("deploy guides"): highlight the title words that match.
    const split = q.includes(' ') ? splitMatch(q, row) : null;
    if (split && split.score >= this.#threshold && split.title.length) {
      const score = Math.max(pathAdj, SPLIT_WEIGHT * split.score);
      return {
        score: score + pageContextBonus(row, ctx, true),
        highlight: split.title,
        pathHighlight: pOk ? pathHighlight : split.path.map((i) => i + row.relOffset),
        matched: 'title',
      };
    }
    if (pOk) return { score: pathAdj + pageContextBonus(row, ctx, false), highlight: [], pathHighlight, matched: 'path' };
    if (split && split.score >= this.#threshold) {
      return {
        score: SPLIT_WEIGHT * split.score + pageContextBonus(row, ctx, false),
        highlight: [],
        pathHighlight: split.path.map((i) => i + row.relOffset),
        matched: 'path',
      };
    }
    return null;
  }

  #rebuildPages(): void {
    const rows = [...this.#pages.values()].sort((a, b) => a.seq - b.seq);
    for (const r of rows) r.inSnapshot = true;
    this.#pageSnapRows = rows;
    this.#titleSnap = rows.length ? fuzzysort.snapshot(rows, { key: 'title' }) : null;
    this.#relSnap = rows.length ? fuzzysort.snapshot(rows, { key: 'rel' }) : null;
    this.#keysSnap = null;
    this.#pageDelta = [];
    this.#deadPages = 0;
  }

  #makeRow(entry: QuickOpenPageEntry, seq: number | undefined): PageRow {
    const path = entry.path;
    const rel = this.#root && path.startsWith(`${this.#root}/`) ? path.slice(this.#root.length + 1) : path;
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    const row: PageRow = {
      path,
      title: entry.title,
      rel,
      relOffset: path.length - rel.length,
      folder: dirOf(path),
      titleFold: fold(entry.title),
      relFold: fold(rel),
      stemFold: fold(dot > 0 ? base.slice(0, dot) : base),
      seq: seq ?? this.#seq++,
      headings: [],
      alive: true,
      inSnapshot: false,
      titleP: undefined,
      relP: undefined,
    };
    const titleKey = row.titleFold.trim();
    let order = 0;
    for (const h of entry.headings ?? []) {
      const text = h.text.trim();
      if (!text) continue;
      if (h.level <= 1 && fold(text) === titleKey) continue;
      row.headings.push({ page: row, text, anchor: h.anchor, level: h.level, order: order++ });
    }
    if (seq !== undefined && seq >= this.#seq) this.#seq = seq + 1;
    return row;
  }

  #attach(row: PageRow): void {
    this.#pages.set(row.path, row);
    let sib = this.#folders.get(row.folder);
    if (!sib) this.#folders.set(row.folder, (sib = new Set()));
    sib.add(row);
    for (const h of row.headings) {
      let g = this.#groups.get(h.text);
      if (!g) {
        g = { text: h.text, fold: fold(h.text), rows: [], inSnapshot: false, prepared: undefined };
        this.#groups.set(h.text, g);
        this.#groupDelta.push(g);
      } else if (g.rows.length === 0 && g.inSnapshot) this.#emptyGroups--;
      g.rows.push(h);
      this.#headingCount++;
    }
  }

  #detach(row: PageRow): void {
    row.alive = false;
    this.#pages.delete(row.path);
    this.#folders.get(row.folder)?.delete(row);
    if (row.inSnapshot) this.#deadPages++;
    else this.#pageDelta = this.#pageDelta.filter((r) => r !== row);
    for (const h of row.headings) {
      const g = this.#groups.get(h.text);
      if (!g) continue;
      const i = g.rows.indexOf(h);
      if (i >= 0) {
        g.rows.splice(i, 1);
        this.#headingCount--;
      }
      if (g.rows.length === 0) {
        if (g.inSnapshot) this.#emptyGroups++;
        else {
          this.#groups.delete(g.text);
          this.#groupDelta = this.#groupDelta.filter((x) => x !== g);
        }
      }
    }
  }

  // --- headings --------------------------------------------------------------------------------------------------

  #searchHeadings(q: string, qFold: string, ctx: Context, limit: number): QuickOpenMatch[] {
    const k = Math.max(limit * 8, MIN_CANDIDATES);
    const matches = new Map<HeadingGroup, Result>();
    if (this.#groupSnap) {
      for (const r of fuzzysort.go(q, this.#groupSnap, { limit: k + this.#emptyGroups, threshold: this.#threshold }))
        if (r.obj.rows.length) matches.set(r.obj, r);
    }
    if (this.#groupDelta.length) {
      for (const r of fuzzysort.go(q, this.#groupDelta, { key: groupPrepared, limit: k, threshold: this.#threshold }))
        if (r.obj.rows.length) matches.set(r.obj, r);
    }
    // Headings of the current page always compete (jumping within the open page is the common case).
    const current = ctx.currentPage === null ? undefined : this.#pages.get(ctx.currentPage);
    for (const h of current?.headings ?? []) {
      const g = this.#groups.get(h.text);
      if (!g || matches.has(g)) continue;
      const r = fuzzysort.single(q, (g.prepared ??= fuzzysort.prepare(g.text)));
      if (r && r.score >= this.#threshold) matches.set(g, r);
    }

    const groups = [...matches].sort((a, b) => b[1].score - a[1].score);
    const scored: { h: HeadingRow; score: number; highlight: readonly number[] }[] = [];
    let budget = MAX_HEADING_ROWS;
    for (const [g, r] of groups) {
      if (budget <= 0) break;
      const indexes = r.indexes;
      const base = r.score + textBonus(g.text, g.fold, indexes, qFold);
      const rows = g.rows.length > budget ? prioritize(g.rows, ctx, budget) : g.rows;
      budget -= rows.length;
      for (const h of rows) scored.push({ h, score: base + headingContextBonus(h, ctx), highlight: indexes });
    }
    scored.sort((a, b) => b.score - a.score || a.h.page.seq - b.h.page.seq || a.h.order - b.h.order);
    return scored.slice(0, limit).map(({ h, score, highlight }) => headingMatch(h, score, highlight));
  }

  /** `#` with nothing after it: the current page's outline, then recent pages, then corpus order. */
  #listHeadings(ctx: Context, limit: number): QuickOpenMatch[] {
    const out: QuickOpenMatch[] = [];
    const seen = new Set<PageRow>();
    const take = (row: PageRow | undefined) => {
      if (!row || seen.has(row)) return;
      seen.add(row);
      for (const h of row.headings) {
        if (out.length >= limit) return;
        out.push(headingMatch(h, 0, []));
      }
    };
    if (ctx.currentPage !== null) take(this.#pages.get(ctx.currentPage));
    for (const path of ctx.recentRank.keys()) {
      if (out.length >= limit) return out;
      take(this.#pages.get(path));
    }
    if (out.length < limit) {
      const rows = [...this.#pages.values()].sort((a, b) => a.seq - b.seq);
      for (const row of rows) {
        if (out.length >= limit) break;
        take(row);
      }
    }
    return out;
  }

  #rebuildGroups(): void {
    for (const [text, g] of this.#groups) if (g.rows.length === 0) this.#groups.delete(text);
    const groups = [...this.#groups.values()];
    for (const g of groups) g.inSnapshot = true;
    this.#groupSnap = groups.length ? fuzzysort.snapshot(groups, { key: 'text' }) : null;
    this.#groupDelta = [];
    this.#emptyGroups = 0;
  }

  // --- misc ------------------------------------------------------------------------------------------------------

  #createTarget(currentPage: string | null): { folder: string; label: string } {
    const root = this.#root;
    let folder = currentPage === null ? root : dirOf(currentPage);
    if (root && folder !== root && !folder.startsWith(`${root}/`)) folder = root;
    const rel = folder === root ? '' : root ? folder.slice(root.length + 1) : folder;
    const label = rel ? `${rel}/` : root ? `${root.slice(root.lastIndexOf('/') + 1)}/` : '/';
    return { folder, label };
  }
}

// --- scoring helpers ---------------------------------------------------------------------------------------------

const titlePrepared = (r: PageRow): Prepared => (r.titleP ??= fuzzysort.prepare(r.title));
const relPrepared = (r: PageRow): Prepared => (r.relP ??= fuzzysort.prepare(r.rel));
const groupPrepared = (g: HeadingGroup): Prepared => (g.prepared ??= fuzzysort.prepare(g.text));

function textBonus(text: string, lowerFold: string, indexes: readonly number[], qFold: string): number {
  let b = 0;
  if (lowerFold === qFold) b += EXACT_BONUS;
  else if (lowerFold.startsWith(qFold)) b += PREFIX_BONUS;
  b += WORD_START_BONUS * wordStartRatio(text, indexes);
  return b;
}

function pathBonus(row: PageRow, indexes: readonly number[], qFold: string): number {
  let b = 0;
  if (row.stemFold.startsWith(qFold)) b += STEM_PREFIX_BONUS;
  if (row.relFold.startsWith(qFold)) b += PATH_PREFIX_BONUS;
  b += PATH_WORD_START_BONUS * wordStartRatio(row.rel, indexes);
  return b;
}

/** Recency reorders comparable matches; for path-only matches it counts half, so it cannot lift them over titles. */
function pageContextBonus(row: PageRow, ctx: Context, titleMatched: boolean): number {
  let b = 0;
  const rank = ctx.recentRank.get(row.path);
  if (rank !== undefined) b += RECENT_BONUS * (1 - rank / RECENT_WINDOW) * (titleMatched ? 1 : 0.5);
  if (ctx.currentFolder !== null && row.folder === ctx.currentFolder) b += SAME_FOLDER_BONUS;
  return b;
}

function headingContextBonus(h: HeadingRow, ctx: Context): number {
  let b = HEADING_LEVEL_BONUS[Math.min(Math.max(h.level, 0), 6)] ?? 0;
  if (ctx.currentPage !== null && h.page.path === ctx.currentPage) b += HEADING_CURRENT_PAGE_BONUS;
  const rank = ctx.recentRank.get(h.page.path);
  if (rank !== undefined) b += HEADING_RECENT_BONUS * (1 - rank / RECENT_WINDOW);
  if (ctx.currentFolder !== null && h.page.folder === ctx.currentFolder) b += HEADING_SAME_FOLDER_BONUS;
  return b;
}

/** Share of matched runs that start at a word boundary (start, after a non-alphanumeric, camelCase, digit change). */
function wordStartRatio(text: string, indexes: readonly number[]): number {
  if (indexes.length === 0) return 0;
  let runs = 0;
  let starts = 0;
  let prev = -2;
  for (const i of indexes) {
    if (i !== prev + 1) {
      runs++;
      if (isWordStart(text, i)) starts++;
    }
    prev = i;
  }
  return runs ? starts / runs : 0;
}

const ALNUM = /[\p{L}\p{N}]/u;

function isWordStart(text: string, i: number): boolean {
  if (i <= 0) return true;
  const prev = text[i - 1]!;
  const cur = text[i] ?? '';
  if (!ALNUM.test(prev)) return true;
  if (prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z') return true;
  const pd = prev >= '0' && prev <= '9';
  const cd = cur >= '0' && cur <= '9';
  return pd !== cd;
}

/** Every word of `q` must match the title or the path; returns the merged highlights and a mean score. */
function splitMatch(q: string, row: PageRow): { score: number; title: number[]; path: number[] } | null {
  const words = q.split(/\s+/).filter(Boolean);
  const title: number[] = [];
  const path: number[] = [];
  let sum = 0;
  for (const w of words) {
    const t = fuzzysort.single(w, (row.titleP ??= fuzzysort.prepare(row.title)));
    const p = fuzzysort.single(w, (row.relP ??= fuzzysort.prepare(row.rel)));
    const ts = t?.score ?? 0;
    const ps = (p?.score ?? 0) * PATH_WEIGHT;
    if (!t && !p) return null;
    if (ts >= ps && t) {
      title.push(...t.indexes);
      sum += ts;
    } else if (p) {
      path.push(...p.indexes);
      sum += p.score;
    }
  }
  return { score: sum / words.length, title: [...new Set(title)].sort((a, b) => a - b), path: [...new Set(path)].sort((a, b) => a - b) };
}

function prioritize(rows: readonly HeadingRow[], ctx: Context, n: number): HeadingRow[] {
  return [...rows].sort((a, b) => headingContextBonus(b, ctx) - headingContextBonus(a, ctx) || a.page.seq - b.page.seq || a.order - b.order).slice(0, n);
}

function plainPage(row: PageRow): QuickOpenMatch {
  return { item: { kind: 'page', title: row.title, path: row.path }, score: 0, highlight: [], ranges: [], pathHighlight: [], matched: 'none' };
}

function headingMatch(h: HeadingRow, score: number, highlight: readonly number[]): QuickOpenMatch {
  return {
    item: { kind: 'heading', title: h.text, path: h.page.path, anchor: h.anchor, level: h.level, pageTitle: h.page.title },
    score,
    highlight,
    ranges: highlightRanges(highlight, h.text),
    pathHighlight: [],
    matched: highlight.length ? 'title' : 'none',
  };
}

/** Case- and diacritics-insensitive form used for the exact/prefix boosts (fuzzysort itself remaps the same way). */
function fold(s: string): string {
  return (/[\u0080-￿]/.test(s) ? s.normalize('NFKD').replace(/[̀-ͯ]/g, '') : s).toLowerCase();
}

function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function trimSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function clampLimit(v: number | undefined, fallback: number): number {
  if (v === undefined || !Number.isFinite(v)) return fallback;
  return Math.max(0, Math.floor(v));
}
