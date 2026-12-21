/**
 * @gitedit/search — quick-open matcher (FR-LINK-01, FR-EDIT-10 link picker) and full-text search (FR-SRCH-01: an
 * in-memory BM25 index with snippets and filters, D-32). DOM-free, Node-free; runs in the workspace worker.
 *
 * Quick open semantics (fuzzysort scoring):
 * see `./quickopen.ts`. In short: a leading `#` restricts the search to headings; an empty query lists recent pages
 * (up to 4); pages match on title first, then path (a path-only match shows the title without highlight), top 5;
 * headings top 4; "Create page" when nothing matches. Highlights are UTF-16 indices into the displayed text.
 */
export {
  createQuickOpenIndex,
  parseQuickOpenQuery,
  type ParsedQuery,
  type QuickOpenCreate,
  type QuickOpenHeadingEntry,
  type QuickOpenIndex,
  type QuickOpenIndexOptions,
  type QuickOpenItem,
  type QuickOpenMatch,
  type QuickOpenPageEntry,
  type QuickOpenPatch,
  type QuickOpenResults,
  type QuickOpenSearchOptions,
} from './quickopen';
export { highlightRanges, type HighlightRange } from './highlight';

export {
  createFullTextIndex,
  parseFullTextQuery,
  type FacetValue,
  type FullTextDocument,
  type FullTextFacets,
  type FullTextHeading,
  type FullTextIndex,
  type FullTextQueryOptions,
  type FullTextResults,
  type ParsedFullTextQuery,
  type QueryTerm,
  type SearchFilters,
  type SearchHit,
  type TextMark,
} from './fulltext';
export { foldKey, tokenize, type Token } from './tokenize';
