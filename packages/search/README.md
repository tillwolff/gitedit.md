# @gitedit/search

Quick open (Ctrl/Cmd+P) matching over page titles, paths and headings (D-19), and full-text search over page text
(D-32). **Status: both implemented and benchmarked.**

## Responsibilities

| Export | Contract |
| --- | --- |
| `createQuickOpenIndex({ root, threshold, maxRecent })` | `fuzzysort` 4 index: `setPages(pages)` (workspace tree titles + link index headings), `setItems(items)` (the flat `Workspace.quickOpenItems()` shape), `update({ upsert, remove, renames })`, `recordVisit(path)` / `setRecentPaths` / `recentPaths()`, `search(raw, { currentPage, recentPaths, pageLimit, headingLimit, recentLimit })` |
| `QuickOpenResults` | `mode` (`recent` / `search` / `headings`), `pages` (top 5), `headings` (top 4), `total`, `createTarget` (always), `create` (only when the no-results block offers "Create page") |
| `QuickOpenMatch` | `item`, `score`, `highlight` (UTF-16 indices into the title), `ranges` (merged half-open ranges), `pathHighlight`, `matched` (`title` / `path` / `none`) |
| `parseQuickOpenQuery(raw)` | leading `#` = headings only; trimmed query |
| `highlightRanges`, `highlightSegments` | indices -> ranges / segments for the HighlightedText component (never splits a surrogate pair) |
| `createFullTextIndex()` | in-memory full-text index (FR-SRCH-01, D-32): `upsert(doc)`, `remove(path)`, `has`, `paths`, `clear`, `size`, `query(q, filters, { limit, signal })` → `FullTextResults`, `facets()` (tags and statuses with page counts) |
| `FullTextDocument` | `path`, `title`, plain `text` (blocks on lines), `headings` (`offset` into `text`, `text`, `anchor`), `tags`, `status`; the app builds it with `searchDocument()` |
| `SearchHit` | `title` + `titleMarks`, one-line `snippet` + `marks`, `heading` (`text`, `anchor`, `marks`) of the best match, `matches`, `score`, `tags`, `status` |
| `SearchFilters` | `pathPrefix` (folder or page), `tags` (any of), `status` (any of); case-insensitive |
| `parseFullTextQuery(raw)` | words (ANDed, each also a prefix), `"phrases"`, multi-token words as phrases, `-exclusions` |
| `tokenize`, `foldKey` | the tokenizer: regex word runs, `Intl.Segmenter` for Han/Kana/Hangul/Thai, folded keys, offsets into the original text |

Semantics (design-specs/QuickOpen.md section 4.2, with fuzzysort scoring instead of the board's toy scorer):

- Empty query: "Recent pages", up to 4, most recent first, no highlights.
- `#…`: headings only; `#` alone lists the current page's outline, then recent pages' headings.
- Pages match on the title, else the path relative to the docs root (a path-only match shows the plain title). Ranking:
  fuzzysort score, title over path (path weight 0.75), exact / prefix / word-start boosts, recency (`recordVisit`) and
  the current page's folder; headings are boosted in the current and recent pages. Multi-word queries may split across
  title and path.
- "Create page “{query}” in {label}" only when a non-empty, non-`#` query has no results (the spec's proposal for `#zz`);
  the target is the current page's folder, else the docs root.
- The board's query table (QuickOpen.md 4.3) is a test (`test/search.test.ts`).

Performance (NFR-02, `test/bench.test.ts`, synthetic 5,000-page corpus with a small vocabulary, so most queries match
thousands of items; numbers from a shared 8-thread Windows laptop): titles + paths median 0.9-1.3 ms, p90 2.8-4.7 ms
per cold query; typing sequences median 0.8-1.1 ms. With 20,000 headings on top: median 1-2 ms, p90 3.2-6.3 ms. Under
load (other test runs in parallel) the timings grow 2-3x. Updates of one page cost about 0.02 ms (delta list, snapshot
compaction after 256 changes). The test asserts medians < 5 ms and p90 < 10 ms (best of up to 5 attempts);
`GITEDIT_BENCH_STRICT=1` also holds the p90 to 5 ms. About 60 % of a query is fuzzysort itself.

Full-text semantics (`src/fulltext.ts`):

- Ranking: BM25 (k1 1.2, b 0.75) over the body, plus the title (weight 3) and the headings (weight 1.5). A prefix
  expansion counts 0.4-0.8 of an exact match (at most 64 expansions, the most frequent). A term scores its best
  expansion. Pages whose title has every term rank higher; an exact title match ranks first.
- Phrases are checked on per-page term-id sequences (`Uint32Array`), so neither phrases nor snippets re-tokenize for
  matching.
- Snippets: about 160 characters, the tightest window covering the most distinct terms, cut at word boundaries, `…`
  where cut. They stay inside the section of the match. A match in the heading itself is marked on `heading.marks`,
  and the snippet then shows the section's text. A first line that repeats the title is skipped for title-only hits.
- An empty query with filters lists the matching pages by title; without filters it returns `searched: false`.

Full-text performance (`test/fulltext-bench.test.ts`, 5,000 synthetic pages of about 700 words with a Zipf-like
vocabulary of 20,000 words, 24.6 M characters):
- Build: about 1.7 s.
- Queries, including the snippets of the top 50 hits: median 5 ms, p90 about 10 ms. With filters: median 0.5 ms.
- One page update: about 0.5 ms.
- Asserted: median < 10 ms with `GITEDIT_BENCH_STRICT=1` (< 20 ms otherwise, for loaded CI machines), p90 < 30 ms.

## Layering

Depends on `@gitedit/platform` and `fuzzysort`. DOM-free, Node-free; runs in the workspace worker.

## Requirements

FR-LINK-01 (quick open), FR-EDIT-10 (link picker search), FR-SRCH-01 (full-text search with snippets and filters),
NFR-02.

## TODO

- [x] `parseQuickOpenQuery`
- [x] `createQuickOpenIndex` (fuzzysort snapshots, recent pages, headings mode, highlight ranges, create rule)
- [x] Benchmark: 5,000 pages, < 5 ms per query
- [ ] Replace the mock scorer in `packages/app/src/services/mock/quickopen.ts` / wire the real `SearchService` (app owner)
- [x] Full-text index (D-32): tokenizer, BM25, prefix / phrase / exclusion queries, section-aware snippets, filters,
      facets; wired through the workspace worker (`fullTextSearch`) to `AppServices.search.fullText`
- [x] Benchmark: 5,000 pages, < 10 ms per full-text query with snippets
- [ ] Full-text: stemming or typo tolerance (only prefixes today), persisting the index between sessions

## Tests

`pnpm --filter @gitedit/search test` or `pnpm vitest --project search` (`--silent=false` prints the benchmark).
