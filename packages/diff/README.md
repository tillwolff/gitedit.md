# @gitedit/diff

Diffs for people who do not read diffs: the rendered (block-level, mdast-based) diff engine, the source diff model,
the view models the Changes and Compare screens render, split-view pairing, the CodeMirror source diff view, and the
merge-conflict model with resolutions and undo (D-10). **Status: implemented and tested** (see "What is done").

## Entry points

| Entry | What it holds |
| --- | --- |
| `.` (`src/types.ts`) | All data types: `PageDiff`, `DiffNode`, `ChangeKind`, `BlockRef`, `InlineToken`, `InlineDetail` / `LineDetail` / `TableDetail` / `VisualDetail`, `PropertyRow`, `SourceDiffModel` (hunks + every line), `RenderedDiffBlock`, `DiffRun`, `SourceDiffRow`, split rows |
| `.` (`src/engine.ts`) | `computePageDiff(oldSide, newSide, o)` (parsed sides by OID), `diffMarkdown(oldText, newText, o)` (parses first), `computeSourceDiff(oldText, newText, o)` |
| `.` (`src/view.ts`) | `toRenderedDiffBlocks` (folds unchanged runs), `expandRenderedFold`, `toSourceDiffRows` (hunks + folds), `expandSourceFold`, `sourceChangeIds`, `linkChanges` (rendered change → source row), `pairRenderedForSplit`, `pairSourceForSplit`, `runsForSide`, `parseWordDiff` / `formatWordDiff`, `srRunText` |
| `.` (`src/merge.ts`) | `buildMergeDocument` (from index stages 1/2/3; `refine: 'words'` merges conflicts word by word for an open page that changed on disk), `mergeTexts` (that combining as text, `null` when words still conflict; D-37), `buildMergeDocumentFromMarkers` (working tree with `<<<<<<<`), `hasConflictMarkers`, `applyResolutions`, `diffConflictRegion` (Mine/Theirs pane blocks), `toggleResolution`, `isTicked`, `resolutionSummary`, `mergeCounts`, `initialEditText`, `UndoStack`, `MergeResolver` (the Merge board's state machine) |
| `./codemirror` | `createSourceDiffView` (`MergeView` side by side, `unifiedMergeView` inline, word highlights, collapse unchanged, chunk navigation), `whitespaceInsensitiveDiff` (`DiffConfig.override`) |

The mock services (`packages/app/src/services/mock/data/diffs.ts`) produce the same view-model shapes. Shapes were only
extended (optional fields), never renamed.

## How it works

**Line diffs** use a port of git's xdiff Myers implementation (`internal/xdiff.ts`: record cleanup, middle snake with
git's heuristics, change compaction without the indent heuristic, edit script). Source hunks therefore equal
`git diff --no-indent-heuristic` (tested against git on generated files and the board fixtures).

**Rendered diff** (IMPLEMENTATION 3.6): block tree per side (leaves vs containers; `hash` = kind + attributes +
exact source, containers hash their children so renumbered lists match; `normHash` whitespace-normalized) →
alignment (common prefix/suffix, patience anchors + LIS, Myers between anchors, Dice pairing θ = 0.5 with
word-bigram Dice, cell-multiset Dice for tables, token Dice for code/math/Mermaid, unique equal keys → moves) →
leaf details (inline word diff on `Intl.Segmenter` tokens with mark stacks, atomic code/math/images, diff-match-patch
plus a token-level semantic cleanup; format changes; tables by header-aligned columns and rows; code by line diff
with word highlights; Mermaid/math before/after plus the source line diff; images old/new `src`). Every leaf carries
a detail, so the view model needs nothing but the `PageDiff` (structured-clone safe, RPC-able).
`diffMarkdown` parses the old version only: the new one is that parse with the blocks around the changed region
parsed again (`@gitedit/markdown` `reparse`, identical to a full parse), so a long page with a small change costs one
page parse, not two (NFR-04). A changed region over 8 KB (changes at the top and at the bottom, a moved section) is
split into its runs of changed lines (xdiff) and re-parsed as separate windows (`reparseRegions`); a page changed
everywhere still costs two parses.

**Change navigation** (FR-DIFF-11): `PageDiff.changes` has one id per change: a modified block, or a run of
inserted/deleted blocks (`groups` lists the members; `fm` = front matter). Board counters: Changes "1 of 3",
Compare "1 of 6". Source view: `sourceChangeIds(rows)`.

**Folding**: hierarchical; unchanged siblings next to a change stay as context (an unchanged list item shows its
first paragraph and folds the rest: "1 unchanged code block"), longer runs fold. Source rows fold between hunks.

**Merge**: a port of xdiff's `xdl_merge` (`internal/diff3.ts`): `zealous` = `git merge` (default), `zealous-alnum`
= `git merge-file`, `diff3` style like git. Unresolved results keep git markers, so the fixture's working tree is
reproduced byte for byte, in the length of the file's `conflict-marker-size` too (`MergeInput.markerSize` /
`MarkerInput.markerSize`, as `git merge-file --marker-size`; a length above `MAX_MARKER_SIZE` counts as seven). `granularity: 'blocks'` widens regions to whole list items / blocks / tables and joins
regions that meet (default `lines` keeps git's regions and counts). Renumbering follows Merge.md.

## Layering

- Root entry: DOM-free (runs in the markdown worker). Depends on `@gitedit/markdown`, `@gitedit/text`,
  `@gitedit/platform`, `@sanity/diff-match-patch`.
- `./codemirror` uses the DOM and `@codemirror/*`; no `react`.
- Revision selection, rename detection and blob reading are `@gitedit/git`'s job; this package diffs text and trees.
  Callers decode blobs with `@gitedit/text` and encode results with the file's encoding (CRLF/BOM survive).

## Requirements

FR-DIFF-03 (page data for both scopes), FR-DIFF-04 (source side-by-side and inline, word highlights),
FR-DIFF-05, FR-DIFF-06 (rendered side-by-side and inline), FR-DIFF-07 (tables per cell, code per line),
FR-DIFF-08 (Mermaid and math before/after + source), FR-DIFF-09 (image data; component deferred), FR-DIFF-10 (front
matter table), FR-DIFF-11 (next/previous, counts, collapse, ignore whitespace), FR-GIT-07 (conflict resolution
model), NFR-04 (benchmark), NFR-11 (screen-reader labels on blocks and runs). Design: design-specs/Changes.md,
Compare.md, Merge.md, MergeStart.md.

## What is done

- [x] View models and split pairing, folds with expandable hidden blocks/lines, screen-reader labels
- [x] `computeSourceDiff` (git-equal hunks, heading context, word highlights incl. reflowed paragraphs, ignore
      whitespace = `git diff -w`)
- [x] `computePageDiff` (alignment, moves, inline/table/code/visual details, front matter, stats, change groups)
- [x] `toRenderedDiffBlocks`, `toSourceDiffRows`, `linkChanges`
- [x] `buildMergeDocument`, `buildMergeDocumentFromMarkers`, `applyResolutions`, renumbering, `MergeResolver`
- [x] Open regions written in the file's `conflict-marker-size` (`markerSize` on both inputs; FR-GIT-07)
- [x] `mergeTexts` and `refine: 'words'` (D-37): an open page's edits and a change on disk are combined word by word;
      only lines with a word conflict stay regions (fast-check: `mergeTexts` and the merge document always agree)
- [x] `createSourceDiffView` (CodeMirror merge view), styled with the `--ge-diff-*` tokens
- [x] Benchmark for NFR-04 (`test/bench.test.ts`): 1,000-line page, 30+ modified blocks: diff ≈ 40 ms, ≈ 180 ms
      including parsing both sides (idle machine; with other test projects in parallel ≈ 125 ms diff, ≈ 660 ms incl. parsing; the
      assertions use the fastest of 5 runs: diff work < 300 ms, total < 1 s); the worker's whole page diff of a
      rewritten page grows with its length (40,000 vs 10,000 lines: under 7 times the time, about 5; 10 before the
      parse and link fixes)
- [x] Long pages parse once per diff (`test/big-page.test.ts`: counted parse work, and exactly the diff two full parses
      give), also with changes far apart and moved sections (micromark's input counted, property test over a long page). Through the real services, one changed line: 1,000 lines 218 → 154 ms, 20,000 lines (1.2 MB) 3.6 → 2.1 s

## Deferred / known limits

- Image and draw.io diff component (2-up, swipe, onion skin; FR-DIFF-09): the engine supplies `oldSrc`/`newSrc`.
- `git merge` (merge-ort) uses histogram diff; the port implements Myers. Regions built from stages equal git's on
  the fixtures; for exotic inputs prefer `buildMergeDocumentFromMarkers` on the working tree (exact by construction).
- The `zdiff3` conflict style is not ported (`merge` and `diff3` are).
- Renumbering only touches the ordered list that directly follows a resolved region.
- NFR-04 (under 1 s) holds up to roughly 10,000 lines: the one parse of the page grows linearly with its length
  (~0.5 s for 10,000 lines, ~2 s for 50,000 in the test builds of micromark), a page changed everywhere costs two
  parses (~1 s for 10,000 lines), and a moved section that holds link or footnote definitions is re-parsed as one
  window from its old to its new place. The folds of the rendered view carry every unchanged block they hide (6 MB
  for a 20,000-line page), so expanding a fold needs no second call. A page of one 1 MB line takes ~2 s (parsing,
  and the word diff inside that line).

## Tests

`pnpm vitest run --project diff` (Node; `test/codemirror.test.ts` runs in jsdom). Git parity tests run the system
git in temp directories and skip without git; `test/merge.test.ts` builds `tools/fixture-repo` in `--state merging`.
