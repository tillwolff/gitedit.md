# D-32: Full-text search with an in-memory index in the workspace worker

Status: Accepted · Date: 2026-10-11 · Supersedes: the full-text part of D-19

## Context

FR-SRCH-01 asks for full-text search across the docs root, with highlighted snippets and path, tag and status
filters. D-19 chose SQLite FTS5 (`@sqlite.org/sqlite-wasm` with the `opfs-sahpool` VFS) in a separate search worker,
with MiniSearch 7 as the fallback. Neither package is a dependency, and new dependencies go through the architecture
owner. Both would also bring their own costs: sqlite-wasm needs OPFS and a WASM build reviewed against the
Electron renderer's CSP, and MiniSearch has no phrase queries or snippets. The quick-open index (fuzzysort) already
lives in the workspace worker, next to the link index, which parses every page anyway.

## Decision

- **`@gitedit/search` `createFullTextIndex()`** is our own inverted index (`src/fulltext.ts`, `src/tokenize.ts`), with
  no dependencies:
  - Tokenizer as IMPLEMENTATION 3.8 describes: regex word runs, `Intl.Segmenter` only for Han, Kana, Hangul and Thai
    runs. Keys are lowercased and folded (NFKD without combining marks; CJK only NFKC), and offsets point into the
    original text.
  - BM25 over the body, plus the title (weight 3) and the headings (weight 1.5). Every unquoted word also matches as a
    prefix, ranked below exact matches; this stands in for stemming.
  - `"phrases"` and multi-token words (`roll-back`) are checked against per-page term-id sequences. `-word` excludes.
  - Snippets: the tightest window covering the most distinct terms, kept inside the matched section. Each hit names
    its section (`heading.anchor`), so opening a hit scrolls to it.
  - Filters for folder, front matter `tags` and `status`. Facet counts feed the filter menus. Filters with an empty
    query list the matching pages.
- **The index runs in the workspace worker**, not in a separate search worker. `searchDocument()` turns a page into
  plain text, headings with GitHub anchors, tags, status and title. It is shared with the mock services.
  - The worker feeds the index from the same parse as the link index: on saves, on watcher content and structure
    changes, and from a background sync of the repository listing.
  - The sync re-reads pages whose blob oid changed: a checkout, pull or reset, including ones run in a terminal.
    Dirty pages are kept current by the watcher and by saves.
  - A change of docs root or title source rebuilds the index.
- **UI:** the Search overlay (`overlay=search`, Ctrl/⌘ Shift F) in Quick open's palette language, with folder, tag
  and status menus. Quick open hands its query over (Ctrl/⌘ Shift F, or "Search page text for …" when nothing
  matches).

## Consequences

- No new dependency, no OPFS, no WASM. The index is rebuilt in memory on every open; nothing is persisted.
- Cold build cost:
  - In the index alone: about 1.7 s for 5,000 pages of 700 words (24.6 M characters).
  - In the worker, Markdown parsing and the reads come on top. The sync reads in batches of 50 and answers queries in
    between; results say `indexing` until it is done.
- Queries:
  - Median 5 ms, p90 about 10 ms, the snippets of the top 50 hits included (`test/fulltext-bench.test.ts`, budget
    10 ms). FTS5 was measured at 11 ms.
  - Updating one page costs about 0.5 ms.
- Memory: the page text plus postings, and 4 bytes per token for the term sequences. That is acceptable for docs
  repositories, but not for arbitrary large corpora.
- No stemming or synonyms (prefix matching covers `deploy` → `deployment`, not `froze` → `freeze`). No typo
  tolerance (quick open has it for titles). Both can be added behind the same contract.
- If an index ever has to persist across sessions or outgrow memory, FTS5 can move in behind `FullTextIndex`. The
  worker API (`fullTextSearch`) and `AppServices.search.fullText` stay as they are.

## Amendment (F36, 2026-12-08): word forms, typos, an index kept between sessions

- **Word forms.** Every unquoted word also matches the keys with the same Snowball stem, English or German
  (`packages/search/src/stem.ts`, written by hand from the Snowball algorithm definitions, BSD-3-Clause; no
  dependency: `@orama/stemmers`' English stemmer is the old Porter algorithm with a bug in its `-sion`/`-tion` step,
  and the other packages were unmaintained or unknown). A form counts only on pages in that stemmer's language: front
  matter `lang` / `language`, else the user's Settings languages (passed with each query). Grouping across languages
  would make `modern` find `modes` through the German stemmer on English pages.
- **Typos.** A word that matches nothing accepts keys one edit away (two from 8 letters on), whole or as a word start.
  Only then, so a word that occurs is never widened.
- **Kept between sessions.** The workspace worker writes every indexed page (the `FullTextDocument` and the blob oid
  its text came from) to app data `repo/<RepoId>/search-index` after the cold index, 30 s after a change that came
  with an oid (a checkout or pull; typing does not rewrite it; never while a sync runs, it saves when it ends) and when
  the repository closes. A page gets the listing's oid only when the bytes read hash to it. The next open loads it
  before the first search and reads again only the pages whose oid differs from the listing or that are dirty. The
  pages are stored, not the postings: loading re-tokenizes them but needs no file reads and no Markdown parsing, and
  the format does not depend on the index's internals. Each snapshot carries the worker's `searchDocument` of a fixed page: when that
  output changes, older snapshots are dropped. Above 32 M characters of text nothing is kept (the host reads it as one
  JSON file). Removing the repository from Recent deletes it.
- FTS5 stays the way out if the index ever has to outgrow memory.

