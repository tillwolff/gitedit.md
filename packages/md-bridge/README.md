# @gitedit/md-bridge

The bridge between Markdown text and the WYSIWYG model: the ProseMirror schema, the mdast → ProseMirror projection,
the **format-preserving printer** and the headless canonical document that WYSIWYG and Source mode share (D-05,
D-07, IMPLEMENTATION 3.4). This package carries the most important quality gate of the product: open + save without
edits is byte-identical, and an edit changes only the affected blocks (FR-EDIT-02, NFR-01).
**Status: implemented** (schema, projection, printer with the full fallback chain, text → ProseMirror re-projection,
selection source map, canonical document with the one undo history, Format page / Format table, line wrapping,
Markdown → slice). Model code only: no `prosemirror-view`, no DOM.

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/types.ts` | `BlockId`, `BlockStyle`, `RepoStyle`, `MarkFrame`, `InlineAtom`, `BlockRecord`, `BlockIndex`, `Projection`, `PrintStrategy`, `PrintedBlock`, `PrintResult`, `CanonicalDocSnapshot` |
| `src/schema.ts` | `NODE`, `MARK`, `BLOCK_ID_ATTR`, `LinkKind`, `createSchema()` (GFM + extensions), `INLINE_TEXTBLOCKS`, `CODE_BLOCKS` |
| `src/projection.ts` | `projectDocument`, `projectText`, `printChange`, `reprojectChange`, `reprojectAll`, `offsetToPm`, `pmToOffset`, `offsetRangeToPm`, `formatDocument`, `formatBlock`, `markdownToSlice`, `assertProjectionInSync`, `semanticKey`, `setRawSyntaxProfiles`, `setCorrectionListener`, `DEFAULT_REPO_STYLE` |
| `src/canonical.ts` | `CanonicalDocument` (CodeMirror state: text, selection, **the only history**; codec; drafts), `createCanonicalDocument` |
| `src/history.ts` | the history `StateField` (semantics of `@codemirror/commands` `history()`, plus EOL-override restore and JSON drafts) |
| `src/pm.ts` | `syncTransaction` (adopt a projection with minimal steps), `stripBlockIds` (pastes), `userEventFor` (history grouping), `BRIDGE_META` |
| `src/codemirror.ts` | `toChangeSpec`, `fromChangeSet`, `toChangeSet` |
| `src/style.ts` | `inferRepoStyle` (dominant style of a repo's documents) |
| `src/internal/` | `project` (blocks), `inline` (atoms), `records` (block index), `printer` (transactions, gaps, validation, fallbacks), `fastpath` (typing), `block-print`/`inline-print` (preserving printers), `escape`, `keys` (semantic keys), `reproject` (block windows), `selection` (source map), `rebind`, `defs`, `far`, `parser`, `myers`, `model`, `style` |

## Schema (contract with the editor)

GFM plus GitHub extensions. Every block node carries `blockId`. Style attributes (`bullet`, `delimiter`, `fence`,
heading `style`, rule `markup`) only steer how *new* syntax is written; unchanged syntax keeps its bytes anyway.

- Blocks: `paragraph`, `heading` (`level`, `style: atx|setext`), `blockquote`, `alert` (`alertType`, top-level only,
  GitHub semantics), `bullet_list` / `ordered_list` (`tight`, `bullet`, `start`, `delimiter`), `list_item`,
  `task_item` (`checked`), `code_block` (`info`, `fence`), `mermaid`, `math_block` (`syntax: dollar|fence`),
  `table` / `table_row` / `table_header` / `table_cell` (GFM: inline-only cells, no hard breaks, `align`; span
  attributes exist only for `prosemirror-tables` and are never printed), `horizontal_rule`, `details` (a
  `<details>` group with editable body), `footnote_definition`, `raw_block` (HTML blocks, link reference definitions,
  unknown dialect syntax found by the raw-syntax detectors: verbatim atoms, FR-EDIT-14, FR-MD-11; `kind: 'conflict'`:
  a region between git's conflict markers, see below), `front_matter`
  (non-editable atom; the form edits it through `@gitedit/markdown` `editFrontMatter` + `canonical.apply`).
- Inline: text with marks `strong`, `em`, `strike`, `link` (`href`, `title`, `kind` as found: `inline`, `full`,
  `collapsed`, `shortcut`, `autolink`, `literal`; `ref` the label as written, for a collapsed or shortcut reference
  its text), `code` (a mark, so typing and toggling work; the printer treats a code run as one atom), atoms `image`,
  `math_inline`, `footnote_ref`, `raw_inline` (inline HTML, shortcodes, wiki links), `hard_break`. Soft breaks are
  spaces in ProseMirror; their bytes are kept.
- Edits without a Markdown encoding are normalized by the printer, not rejected: whitespace at the edges of a
  paragraph, cell or emphasis run, empty paragraphs (kept in ProseMirror as *phantom* paragraphs without bytes while
  the user types), hard breaks at a paragraph's edges.

## How it works

**Open** (step 1): `decode` (`@gitedit/text`) → `parse()` (`@gitedit/markdown`, with raw-syntax detection) →
`projectDocument`: one `BlockRecord` per top-level block with its range, mdast, inline atoms (exact source spans of
characters, escapes, entities, breaks with the next line's container prefix, code spans, atoms, mark delimiters)
and the block's inferred style. A source tree per block records containers, line prefixes, list markers,
checkboxes, fence lines, table cells and padding.

**ProseMirror → text** (`printChange`, step 2), one normalized batch per transaction:
1. *Window*: identical leading and trailing top-level nodes are clean (pointer compare); one clean real neighbour on
   each side stays as context (empty paragraphs next to the change come along, so they never widen the window to the
   whole document).
2. *Pairing*: dirty nodes pair with their record by identity, then block id, then position (same node family).
3. *Typing fast path*: a change confined to the inline content of one textblock is spliced in place and validated
   without a parse when the splice is provably inert (letters, digits, spaces and safe punctuation between safe
   neighbours; never at a line start, next to delimiters, atoms, entities, tags or reference brackets), else by
   parsing only that textblock with its wrapper syntax and the referenced definitions. Plain text typed into or
   deleted from a paragraph (also `-`, `#`, `/`, `+`, `=`, `@`, `%`, `^`, which mean nothing in its running text, and a
   `*`, `_`, `~`, `` ` ``, `$`, `[` or `]` alone of its kind there, unless emphasis and strikethrough both appear: micromark
   pairs them in the order they first appear; never a splice that makes or breaks a literal autolink whose word holds
   other syntax; in the marks of the frames around it) is not even printed:
   the change is read off the two ProseMirror nodes, placed in the bytes through the atoms and checked by the same
   rules on the bytes around it, so the edit is exactly the splice. A paragraph's plain characters of one frame context
   are one atom (a run, `runs.ts`; the inline printer and the source map still see one atom per character), so such a
   keystroke costs about the same in a paragraph of 200 KB as in a line (NFR-03). A change in the body of a
   top-level fenced code block (or Mermaid diagram) whose touched lines do not look like a fence is spliced into the
   value lines without a parse, so a keystroke in a block of 5,000 lines costs what one in a short block does (NFR-03).
4. *Preserving print*: textblocks Myers-diff their units against the original atoms (soft break ≡ space, escape ≡
   char, entity ≡ char); kept atoms emit their original bytes; mark spans reuse the original delimiters where they
   cover kept atoms; new marks use the block's inferred style, else the repo style (FR-EDIT-03). Containers align
   children by id and reuse gaps and prefixes; tables change only the edited rows (Q-06).
5. *Validation*: the printed block is re-parsed in context and must mean what the ProseMirror node means (semantic
   keys); neighbours are re-checked when the gap has no blank line, when the pair can merge, or when a block lost
   the predecessor it continued. Fallbacks: `raw-splice` → `escaped-splice` → `block-reprint` → `adopt-bytes`; a
   block quote, alert, details group or footnote is first reprinted with only its changed children fresh (the others,
   and the blank lines between them, keep their bytes), then as a whole
   (corrective: `result.projection.doc !== after`, apply it with `syncTransaction`; reported through
   `setCorrectionListener`, Q-09). `result.offsetOfAfter(pos)` gives the offset a position of `after` was printed
   at, so the editor puts the caret back there (mapping through the replaced blocks would move it to their end).
6. *Corrections*: definition changes, far-reaching syntax (`<details>` groups, pair-based raw syntax, front matter
   appearing at the start) and adopted blocks are re-projected; unchanged blocks keep their nodes.

**Text → ProseMirror** (`reprojectChange`, step 3): undo/redo, Source mode, reloads, link rewrites and merges
re-parse a block window around each edit (one unedited real block of context on each side) and grow it while its
boundary blocks parse differently; edits far apart get a window each, merged only when windows overlap or touch (an
outside change in two sections costs two small windows, D-36), and windows over more than half the blocks become one
full parse; definition changes, far-reaching syntax and swallowed definition suffixes fall back to a full parse.
Unchanged blocks keep their node identity. `offsetToPm` / `pmToOffset` map selections through
the atom source map (a cursor inside markup snaps to the nearest text position). What a textblock shows but its bytes
do not have (the printer drops a paragraph's leading space, as after Enter right before a space, spaces next to a
hard break, and a hard break at a textblock's start or end) is skipped by the source map, so later positions and
ranges still land on their characters.

**Canonical ranges → what WYSIWYG shows** (`offsetRangeToPm(projection, from, to) → { from, to, node }`, problem
underlines and change marks, FR-CHECK-07, FR-AI-27): a binary search finds the top-level block (`offsetToPm` too),
its source tree the innermost node. Text maps
exactly (inside inline code per character); inline atoms the range touches (images, math, entities, escapes) are
included whole; a range of mark syntax only widens to the marked text (a link destination or reference label shows on
the link text, a closing `**` on the bold text); other syntax of a textblock (a heading marker, trailing spaces) shows
on the nearest character. `node: true` names one whole node for a node decoration: code, Mermaid and math blocks, raw
blocks, front matter and rules (node views ignore inner decorations), a textblock without text, and a container whose
own syntax is all the range covers (a list marker, a table's delimiter row, an alert marker). Ranges over several
top-level blocks map their ends; blank lines between blocks give an empty range. DOM-free; 500 ranges on a 1,000-line
page take about 0.6 ms.

### git's conflict regions (FR-GIT-03, FR-GIT-07)

`CanonicalInit.conflicts` / `projectText(text, schema, conflicts)` (`ConflictOptions`: the page's `markerSize`, `conflicted` and a
`regions(doc)` finder; the app passes render's `shownConflicts` over the checks' `scanConflicts` with the page's
`conflict-marker-size` and whether git reports the file as conflicted). Every parse of the page (`parser.ts`: the
document, block windows, the printer's checks) parses again with each region blanked and its first line a thematic
break, as Read does, and adds the region as a raw range of the `git-conflict` detector; it projects as one atomic
`raw_block` of kind `conflict` (block key `conflict(source)`) holding the region's exact bytes, so it prints byte for
byte, Backspace/Delete next to it select it first (raw block), and deleting it removes the whole region (one undo
step). A region whose first line does not stand alone in that parse (it starts inside a fence opened before it) is left
to Markdown, so a record never cuts through a block. Which lines are markers is decided over the whole page, so a page
with a region, a region left to Markdown, or an opening/closing marker line is re-projected in full on every Source
edit (with `conflicted`, a page with a marker line of any kind on every Source edit and print: a lone `=======` is
git's unless a fence far above it makes it code), and a print or Source edit that writes, removes or moves (Move up or down) a marker run of the page's length or a fence is
checked against the whole page; typing elsewhere stays incremental.

## Using it from the editor

```ts
const doc = createCanonicalDocument({ text, encoding, baseBlobOid, history, selection, style });
// WYSIWYG: build the view on doc.projection.doc; in dispatchTransaction:
const before = view.state.doc;
let state = view.state.apply(tr);
if (tr.docChanged && !tr.getMeta(BRIDGE_META)) {
  // lastComposition: the `composition` meta of the previous IME change, so each composition is its own undo step.
  const result = doc.applyTransaction(before, state.doc, { userEvent: userEventFor(tr, lastComposition) });
  lastComposition = tr.getMeta('composition') ?? lastComposition;
  if (result.projection.doc !== state.doc) state = state.apply(syncTransaction(state, result.projection.doc)!);
}
view.updateState(state);
// Undo/redo in every mode go to the canonical history (never prosemirror-history or CodeMirror's history()):
doc.undo(); // then sync: syncTransaction(view.state, doc.projection.doc), cursor: offsetToPm(doc.projection, doc.selection.head)
// Source mode: a CodeMirror view whose changes go to doc.dispatch(spec) and which mirrors doc.changes.
// Paste / insertMarkdown / asset inserts: markdownToSlice(markdown) (repo style, no block ids).
// Save: doc.encodeBytes() (original EOL and BOM, FR-EDIT-16). Drafts: doc.serializeHistory() (Q-11).
// Format page: formatDocument(parse(doc.text), style); Format table: formatBlock(doc.text, doc.projection, id, style).
```

`RepoStyle` matches the workspace config's `markdown` section (`bullet`, `emphasis`, `strong`, `headingStyle`,
`lineWrap`) plus optional `fence`, `orderedDelimiter`, `hardBreak`, `rule`; `inferRepoStyle` gives the dominant
style of existing documents. `lineWrap`: `preserve` keeps line breaks; `none` writes new paragraphs on one line (and
Format page joins lines); a number rewraps every edited or new paragraph as a whole (Q-07 default).

## Layering

Depends on `@gitedit/platform`, `@gitedit/text`, `@gitedit/markdown` (`parse()`, `locateFrontMatter`; the parser is
never forked), `prosemirror-model/state/transform`, `@codemirror/state`. **No `prosemirror-view`, no DOM** (the model
runs headless in tests and workers).

## Requirements

FR-EDIT-02, FR-EDIT-03 (repo style, line wrap), FR-EDIT-14, FR-EDIT-15 (one history across modes), FR-EDIT-16,
FR-LINT-02, NFR-01; supports FR-EDIT-01 (selection mapping), FR-EDIT-06 (GFM tables, Q-06), FR-EDIT-11/12 (paste),
FR-MD-11, FR-CHECK-07 (problem ranges in WYSIWYG). IMPLEMENTATION 3.4, Q-06..Q-09, Q-11.

## Tests and measured results

`pnpm vitest run --project md-bridge` (about 35-60 s; the fidelity suite generates the fixture repository in a temp
directory). Property sizes: `MDB_PROPERTY_RUNS` (default 4,000), `MDB_SEQUENCE_RUNS` (600), seeds
`MDB_PROPERTY_SEED`, `MDB_SEQUENCE_SEED`.

| Suite | What it proves | Result |
| --- | --- | --- |
| `fidelity` (NFR-01, S-1) | open + print is byte-identical: no-op print, *deep* print (every node gets a new identity, so every block goes through the printer) and canonical save; LF, CRLF, BOM and no-final-newline variants | CommonMark 0.31.2: 2,608/2,608; GFM/GitHub examples: 172/172; realistic pages: 8/8; fixture repository (221 files, as stored + 4 variants): 1,105/1,105 |
| `property` (S-1) | random ProseMirror operations (type/delete, marks, split/join, heading level, list items, table cells, rows and columns, wrap/unwrap, fresh blocks of every type, delete/move blocks, attributes, list type, inline atoms): no byte changes outside edited blocks or between untouched neighbours, the projection means what the bytes mean, undo restores the bytes, redo the edit | 4,000 runs (default style, ~3,200 transactions) + 1,000 runs (`lineWrap: 40`, other markers) green; see "seed sweeps" below |
| `sequence` | editing sessions of up to 10 steps mixing WYSIWYG transactions, Source splices, undo and redo on LF/CRLF/BOM/mixed-EOL files; undoing everything restores the original bytes | 600 sessions green; see "seed sweeps" below |
| `edits` | the prototype scenarios (one word in a hard-wrapped paragraph → 1 line, `*quick*` kept; nested item keeps `*` and 4-space indent; one table cell → one row, padding kept; escapes only where needed; CJK and emoji) | green |
| `range` (FR-CHECK-07) | `offsetRangeToPm`: examples per construct (link destinations and reference labels in paragraphs, lists, quotes and cells; delimiters; images, math, entities, escapes, code spans with one or two backticks; node ranges for code/Mermaid/math blocks, raw blocks, definitions, front matter, rules, empty headings, list markers, delimiter rows, alert markers, task checkboxes; trailing spaces; multi-block and blank-line ranges; swapped and out-of-range input); fast-check over every corpus document (`MDB_RANGE_RUNS`, default 3,000, `MDB_RANGE_SEED`): valid positions, node ranges are whole nodes, a range over some block's bytes is never empty, the shown range stays inside the touched blocks; every text range between exactly mapped positions maps back to them (>20,000 ranges); plain character runs show the same text; every link destination widens to its link text; 500 ranges on a 1,000-line page; what ProseMirror shows and the bytes dropped (a paragraph or list item split right before a space, a space after a hard break, a hard break at a paragraph's start): every later offset maps onto its character and back, a trailing space maps as before; fast-check over random splits, item splits, spaces and hard breaks in paragraphs, lists and quotes (up to 1,000 runs): every letter's range shows that letter and maps back | green (also 20,000 runs on seeds 1-3) |
| `history` | undo grouping as in CodeMirror's `history()`: typing joins the previous event, also a plain `input` (a newline typed in Source mode, a WYSIWYG structural change); after a fix, autofix, format, paste, drop, merge or external reload it starts a new step (14 tests) | green |
| `conflicts` (FR-GIT-03, FR-GIT-07) | git's conflict regions with the checks' finder: one `raw_block` of kind `conflict` with the exact bytes, the page around it as Read shows it (no setext heading from `=======`), the page's marker length, markers in fenced code stay code, a fence closed in a version leaves the region to Markdown; in a conflicted file a `=======` without its opening is git's, elsewhere a setext heading and a nested quote stay Markdown; edits around a region print as before, deleting it removes it whole and undo restores the bytes; fast-check: random Source edits (marker lines, fences) re-project as a full projection would (`assertProjectionInSync`, 1,000 runs), random WYSIWYG operations never touch a kept region's bytes and undo restores the page (500), byte-identical round trip (1,000) | green |
| `canonical`, `selection`, `style`, `schema`, `regressions` | history grouping and modes, mixed EOL restore, drafts, external reloads; source-map round trips; repo style, line wrap, Format page/table, paste; schema contract and projection of every construct; one test per fixed bug | green |
| `adversarial` (review) | on `fixtures/nasty.ts` (30 documents: lists in quotes in lists, lazy lines, loose/tight transitions, setext, definitions in odd places, all 7 HTML block kinds, ragged/escaped tables, emphasis edge cases, both hard breaks, entities, fences in lists, tabs, front matter variants, every math form, alerts, footnotes, raw dialect syntax): byte-identical open + save in 5 variants (LF, CRLF, BOM, no final newline, mixed); *fresh print* (paste, `markdownToSlice`, block reprint) of every block of every corpus means the block; WYSIWYG transactions of up to 6 operations (two styles); sessions of up to 20 steps whose Source edits target block boundaries and line starts with structural insertions, on every byte variant; selection round trips, monotonicity and the cursor after typing. Sizes `MDB_ADV_RUNS` (600), `MDB_ADV_SEED` | 150/150 byte-identical; 1,100+ fresh blocks; green, see "adversarial review" below |
| `review-regressions` | one test per bug the adversarial review found (each fails without its fix) | green |
| `long-paragraph` (NFR-03) | typing in one paragraph of 100-200 KB, counted, not timed: plain text typed and deleted in the middle, at both ends (also a phrase with a space after it, and typing on after a space that a parse validated), as an accented or astral letter, in links, bold and emphasis, and the characters that mean nothing in running text or a delimiter alone of its kind, is spliced without printing or parsing the paragraph, which stays a handful of atoms; a delimiter that could pair, one where emphasis and strikethrough both appear, and a splice that makes or breaks a literal autolink with an escape, entity or delimiter in it are printed and stay in sync; a special character's general print compares marks fewer times than the paragraph has characters; 400 random edits of paragraphs in lists and quotes (`MDB_LONG_PARAGRAPH_RUNS`, `MDB_LONG_PARAGRAPH_SEED`): in sync, the source map a fresh projection builds, a splice changes the bytes as the text changes, and the general path (fast path off) makes the same document of every edit the splice took | green; 2,000 runs on seeds 1-5 green |
| `typing-speed` (NFR-03) | a keystroke (letter, space, Backspace, a lone `*`, `` ` `` or `[`) in a 200 KB paragraph, plain and with links and bold, among 300 blocks: spliced without printing or parsing (counted), and the median of the printer's time under a loose bound (40 ms; `GITEDIT_BENCH_STRICT=1`: 8 ms) | green, see "Performance tail" |
| `bench` (S-1) | ~1,000-line page (18 KB) | see below |

Seed sweeps: the property and session tests found about 30 printer and re-projection bugs while this package was
built (each has a test in `regressions.test.ts` or another suite). On the final code, 13 further seeds (101, 103,
108, 111-120), each with 2,000 + 500 property runs and 800 sessions, are green: 25,652 random WYSIWYG transactions
in the property test, and 10,400 sessions with ~28,900 printed blocks, 10,797 Source edits and 3,753 undos.

Adversarial review: the nasty corpus, the fresh-print oracle, longer transactions (up to 10 operations), Source
fuzzing at block boundaries and longer sessions found 23 more bugs, all fixed with a test in
`review-regressions.test.ts`: 9 silent desyncs (the projection no longer meant what the bytes mean, without a
correction), 5 that lost or changed user content (a typed no-break space, a code block whose info has a backtick, `!`
before a link, a backslash ending a link destination, text after an alert marker), 5 avoidable corrective
transactions and 4 selection-mapping errors. Final sweep: seeds 101-108 of the
adversarial suite at `MDB_ADV_RUNS=1500` and seeds 201-204 of the property and session suites (2,000 + 667
property runs, 600 sessions each), green; seed 109 of the adversarial suite found one more desync (empty quote before tab-indented code), fixed in
stage 2 ("Beyond pairs" under "Known limitations").

Performance (`test/bench.test.ts`, run alone on a 4-core laptop shared with ~18 concurrent sessions; the plain
`parse()` of the page is printed as calibration, the prototype measured it at 40-58 ms for 980 lines):

| Measure (1,048 lines, 18 KB) | S-1 target | Measured, calibration 58-88 ms | Measured under heavy load, calibration 142 ms |
| --- | --- | --- | --- |
| projection of the page (parse + project) | < 300 ms | p50 74-96 ms | p50 158 ms |
| keystroke at random positions: printer + block re-parse + verify (600 keystrokes) | p95 < 1 ms | p50 0.12-0.14 ms, p95 0.44-0.61 ms | p50 0.26 ms, p95 1.15-1.18 ms |
| typing sentences with spaces and punctuation into a paragraph, list item, quote and table cell through `CanonicalDocument.applyTransaction` (printer + history) | — | p50 0.32-0.37 ms, p95 0.90-1.15 ms | — |
| undo + re-projection | — | 1.2-3.5 ms | — |

Re-measured in the adversarial review (calibration 68-73 ms): projection p50 78-82 ms; keystroke p50 0.13-0.14 ms,
p95 0.50-0.53 ms (target met); typing through `CanonicalDocument.applyTransaction` p50 0.32-0.46 ms, **p95
1.17-1.48 ms**, so `MDB_BENCH_STRICT=1` does not reliably pass that measure (it asserts 1 ms there although S-1 sets
the 1 ms target for printer + re-parse + verify only); undo + re-projection 1.1-3.6 ms.

Keystrokes that the parse-free check cannot prove safe pay one parse of the edited textblock, so the tail scales
with the parser and the machine load. Set `MDB_BENCH_STRICT=1` to assert the S-1 targets.

## Known limitations

- **No encoding → correction.** Some ProseMirror states have no Markdown encoding; the printer writes the nearest
  bytes and the projection adopts what they mean (`corrective`, Q-09): a tight list whose item gets a second
  paragraph or a loose single-item list (tightness flips), a table row with fewer cells than the header (GFM fills
  it), a hard break in a level 3-6 heading, a heading as a task item's first block, marks that cross each other
  intraword, nested links, two same-marker lists that touch after the block between them was deleted (they merge).
  Random structural operations hit this in ~8-10% of transactions; typing never does.
- **Context-dependent blocks.** Some blocks mean something else next to other neighbours (an empty list item cannot
  interrupt a paragraph, so `>-` after a paragraph line is a quote holding the text `-`; an unclosed fence at the end
  of a container absorbs the blank lines after it). When a neighbour changes, the printer re-validates such pairs and
  corrects the projection if the unchanged bytes now mean something else.
- **Transient WYSIWYG state.** Whitespace at the edges of paragraphs, cells and marks, empty paragraphs, and code
  marks on inline atoms (a code span holds text only) exist only in ProseMirror until the next re-projection of that
  block (bytes and meaning agree). Phantom paragraphs inside a re-parsed window disappear after Source-mode edits and
  undo/redo.
- **Literal autolinks.** `www.example.com` typed in WYSIWYG is an autolink in the bytes but gets its link mark only
  when the block is next re-projected. An `<https://…>` autolink (`kind: 'autolink'`) whose text was edited stays
  `<text>` while the text is a CommonMark autolink to its target (the editor makes the target follow the text);
  otherwise it is written `[text](target)`, also when the text has a `|` in a table cell (the cell needs it escaped,
  and a backslash is literal in `<…>`).
- **Reference links whose whole text is replaced** (typing over it, find and replace) keep pointing at their
  definition while the mark still has its `ref` (the editor drops it with a new target): a full reference stays
  `[new][ref]`, and a collapsed or shortcut reference, whose `ref` is its old text as written, becomes the full
  reference `[new][old]`. The fresh reprint (the last fallback) writes an inline link `[new](target)`.
- **Far-reaching syntax** (`<details>` groups, Docusaurus/DocFX `:::`, MkDocs `!!!`, Liquid `{% raw %}`, JSX
  elements, front matter appearing at the start) is validated with a full parse of the page on the edits that touch
  it (one page parse, not per block).
- **Unclosed fences.** Adding a block after an unclosed fence at the end of the file adds the closing fence line.
- **Rewrapping** (`lineWrap: <n>`) applies to paragraphs only, counts UTF-16 units of the printed line (an inserted
  escape can make a line a character longer), never breaks inside code spans, link destinations or atoms, and keeps a
  word that could open a block on the previous line.
- **Format page / Format table** reprint whole blocks in `format` mode: cell and paragraph text is escaped anew (a
  redundant escape may disappear or appear); inline math is written `$x$`, the form every renderer reads (GitHub's
  `` $`x`$ `` only where `$x$` would not be math: next to a letter or digit, or a formula starting or ending with a
  space); raw blocks, front matter and definitions are never touched; a block whose
  reprint would change its meaning is left alone. A list next to a list of the same type does not take that list's
  marker (they would merge into one list); it gets another one or keeps its own. `formatBlock` aligns top-level
  tables only.
- **Front matter** is an atom; a WYSIWYG change of its `source` attribute is printed verbatim and validated as the
  document start. The form should edit it through `editFrontMatter` + `canonical.apply`.
- **History** is md-bridge's own field with `history()` semantics (md-bridge does not depend on
  `@codemirror/commands`, and needs EOL-override restore and JSON drafts): Source mode must route undo/redo to
  `CanonicalDocument`, not add CodeMirror's `history()`. As there, typing (`input.type*`, `delete*` or unlabelled)
  may join a previous event of any kind (typing after a newline typed in Source mode, which is a plain `input`, or
  after a WYSIWYG structural change belongs to it). One difference: nothing joins a fix, an autofix, formatting, a
  paste or drop, a merge or an external reload (`input.fix`, `input.autofix`, `input.format`, `input.paste`,
  `input.drop`, `merge`, `external-reload`), so text typed right after one is its own undo step (FR-CHECK-08).
- **Raw-syntax profiles**: md-bridge parses fragments with `setRawSyntaxProfiles` (default: all detectors); keep it
  equal to the profiles the document was parsed with.
- **Performance tail**: keystrokes the parse-free check cannot prove safe (syntax characters such as `*`, `_`,
  `` ` ``, `[`, `<`, `&`, `#`, `|`, a character on a line that has no letter before it yet, edits next to delimiters,
  atoms or brackets, textblocks with raw spans) pay one parse of the edited textblock; micromark's fixed per-parse
  setup (~0.1-0.25 ms) dominates those in a short textblock. Plain text typed into a paragraph (also `-`, `#`, `/`
  and a delimiter alone of its kind) is spliced without printing it: a whole editor dispatch (`@gitedit/editor` in
  jsdom, page of 300 other blocks) costs a median 0.7 ms at 50 KB, 1.2 ms at 100 KB and 2.3 ms at 200 KB, 2.5-8 ms
  in a paragraph full of links and bold (the rest is ProseMirror's view update), against 15, 30 and 65 ms (0.5-10 s
  with links) at 2927a14 (`test/typing-speed.test.ts`). Every other keystroke (a delimiter that pairs with another,
  typing inside inline code or right next to a delimiter, a mark toggled) prints the whole textblock and parses it, so
  in one very long paragraph it grows with the length: 40-95 ms at 50 KB, 80-195 ms at 100 KB, 175-430 ms at 200 KB.
  A `[` without its `]` (typed into a paragraph that already has brackets, or the `]` deleted) costs much more,
  0.5-1 s at 50 KB and up to 8 s at 200 KB: micromark-extension-gfm-autolink-literal 2.1.0 walks back to the open
  bracket from every word after it (`previousUnbalanced`), which also slows opening such a page. Making these fast
  needs an incremental inline parse or a patched extension. `inferRepoStyle` infers bullets, emphasis, strong and
  heading style only.
- **New lists next to lists** get another marker (`-` → `*`, `.` → `)`) so they do not merge; when both neighbours
  already use the other markers (ordered lists have only two), the lists merge and the projection is corrected. A
  list that got another marker gets its own back once a block with text separates it from its neighbour (a paragraph
  typed between two items keeps the rest of the list as written, also in a quote or a nested list). A list that an emptied paragraph leaves next to a
  list with its marker gets another marker too (only its markers change), so the two lists and the empty line stay.
  So does a list reprinted next to a list with its marker (an item added, indented or checked in the rest of a list
  that Enter twice split off: it is written with its own marker otherwise, and the parts would merge). The other
  marker differs from the real blocks on both sides, also when one of them is outside the blocks being printed, and
  in a quote, alert or list item, so the user's untouched list after it keeps its marker (when both delimiters of an
  ordered list are taken, the list in front of it takes the other one, as at the top level); the list after the split
  part keeps the blank line it had in front of it there too. Ordered items keep their numbers; only the first one
  means something (the start). Items that leave a list that does not count up (all `1.`, or `3. 4. 7.`) take their
  number along by node identity (edit-time state, as `forcedTight` is): the rest of a list split by Enter twice keeps
  them after its start, and Backspace joins it again as written (`1. a\n1. b\n1. c` stays). Items that leave a list
  counting up are numbered on by the list they join.
  In a container a list's bytes run on to the line of the block after it (`> - a\n> ` before `> * b`); once that block
  is gone (a list joined into it), the list is printed without that tail, so no empty `>` line is left behind; so is
  the line of that block when another block follows now (Enter twice and Backspace in a quote change nothing). Empty
  lines (phantom paragraphs) have no bytes: two blocks with only such lines between them keep the gap they have in
  the source, also once the empty line is deleted (no `> ` line is added after a list's tail). The blank `>` line
  after a list belongs to the innermost list of its last item: an item added after that one leaves it at the end of
  the list (in front of the new item it made the list loose and the next block follow it without a blank line), a
  list turned into the other kind keeps it in front of the next block, and so does a new block after the list. A
  paragraph after a list whose last item gets text (an empty item typed into) gets the blank line that keeps it out
  of the item (it would be a lazy continuation line).
- **Blocks in tight list items**: a new quote, fence, ATX heading or `***` rule after an item's paragraph follows it
  without a blank line (the list stays tight); a second paragraph still has no tight encoding, nor has a list after
  the paragraph that cannot interrupt it (CommonMark 5.2: numbered from another start than 1, or with an empty first
  item; under the paragraph `-` is a setext underline or more text). micromark checks every list that starts on that
  line, so that includes a first item that starts with such a list (`- - ` is an item with the text "-" there, `- 2. b`
  one with "2. b") or with such a list in a block quote (`- > - `). Such a list gets a
  blank line, so its items stay items and the list becomes loose (a correction). So does an existing sub-list right
  after the paragraph whose first item becomes empty (Enter at its start, its text deleted). An empty first sub-item
  under the item's text has no tight encoding at all: an empty list item always starts with a blank line (5.2, rule
  3), such an item cannot interrupt a paragraph (5.2, exception 1), so the paragraph must end before it, without
  other content only by a blank line, and that line lies between two blocks of the item: the list is loose (5.3).
  Such a list keeps the
  user's nodes with `tight: false` and `forcedLoose: true` (the correction only changes `tight`, so empty lines and
  the caret stay): it prints its items tight wherever their blocks allow, so new items get no blank line and the
  blank line goes, and the list is tight again, once nothing needs it (the sub-item has text, the paragraph after a
  sub-list was deleted). An item whose text was deleted in front of a list that starts with an empty item starts that
  list on the next line (`-\n  - - `: on the marker line `- - - ` is a thematic break); text typed into the item goes
  on its marker line again (`- x\n  - - `), where it was. A task item whose text was deleted in front of its sub-list
  writes `- [ ]` on a line of its own, which is a paragraph to the parser: a sub-list there that cannot interrupt it
  (its first item emptied) gets the blank line too (`- [ ]\n  - ` would make "[ ]" a setext heading), and the task
  item keeps its nodes when the list becomes loose by it (the bytes mean a list item with the paragraph "[ ]").
  An item left with nothing of a block that started on the line after its marker (`-\n  foo` with its text deleted,
  Enter in the empty text in front of such a list) ends on its marker line (`-`): the line break in front of that block
  would be a blank line in the item, and the list loose by it.
  A list projected from the bytes (opening the page, undo and redo, a Source edit) is
  `forcedLoose` too when its only blank lines are such ones (in front of a sub-list after a paragraph that it cannot
  interrupt, in front of a paragraph after a sub-list), so it behaves as after the live edit; any other blank line
  makes it loose as written. The mirror case is `forcedTight`: a list loose as written whose blank lines
  cannot be written now (the one item that Enter twice leaves in front of the rest, an item whose paragraph was
  emptied in front of its code block, quote or sub-list) is projected tight, and writes a blank line again wherever one
  can be (between its new items, and in front of the block once the paragraph has text), so it is loose again as the
  user wrote it. `forcedTight` is edit-time state only: its bytes keep no trace of the blank lines, so after undo and
  redo or reopening such a list is tight as written. A list that was forced either way is the user's again when its
  print changes `tight` back. A list loose only by a blank line inside an item (`- a\n\n  more\n- b`) writes no blank
  line in front of a new or rejoined item either, as its items are written; only the item split off that item (Enter
  at the start of `more`) takes over its blank line (`- a\n\n- more\n- b`), so the list stays loose. The `[!NOTE]` line of an alert is a
  paragraph to the parser too: a list right under it whose first item is empty gets the blank `>` line after it, so
  the alert keeps its type and its new item; so does a `---` rule or a `===` line as its first block. Such a blank
  line written by the printer (also in front of a list whose first item was emptied after a paragraph, at the top level
  or in a quote) goes again once the item has text; it is edit-time state by node identity, as `forcedTight` is, so a
  blank line the user wrote there (or one left after undo, redo or reopening) stays.
- **Fresh print** (paste, `markdownToSlice`, block reprint, Format page) writes nested marks of one type
  (`*(*a*)*`, two em marks in ProseMirror) as one mark, and a footnote reference printed without its definition as
  text. Pasting reference links together with their definitions in one transaction prints the right bytes but
  reports a (meaning-preserving) correction: verification uses the definitions from before the transaction.
- **Parser quirk corrected**: micromark counts the blank `>` line that ends a list in a block quote (before another
  list) as a gap in the list (mdast `spread`). The projection reads a list as loose only for a blank line between its
  items or between the blocks of an item (CommonMark), so such a list is tight and a new item does not add blank lines
  between the others. HTML rendered from mdast (`@gitedit/render`) still shows that list loose.
- **Raw inline atoms** whose source parses as several nodes (an editor command inserting `<kbd>K</kbd>` as one
  `raw_inline`) are adopted as the three nodes the parser sees (`<kbd>`, `K`, `</kbd>`).
- **Selection** inside a code span maps proportionally assuming a one-backtick fence; in fenced code whose lines a
  tab indents differently from the value, columns are aligned to the line ends.
- **Beyond pairs** (fixed in stage 2): a validated pair is re-checked together with the next block when those two
  can interact (`>\n    \tq\n\t>\ti`: two tab-indented code blocks after an empty quote merge once the quote gets
  a paragraph); the merge is then adopted as a correction (`MDB_ADV_SEED=109` is green). Chains longer than three
  blocks are not re-validated.
- **Alerts**: `> [!NOTE]` followed by inline content on the same line (`[!NOTE][x](u)`) is a plain quote (GitHub
  semantics), in md-bridge and in `@gitedit/markdown` `detectAlert`. `parse()` no longer asserts on `-\n[ ] task` in
  development builds.
- **Empty task items** are written `- [ ]` (no GFM encoding; a list item showing "[ ]" until text is typed, then
  `- [ ] text` without a trailing space). So is a task whose text was cleared in front of a sub-task or another
  block: `- [ ]` goes on a line of its own and the block follows on the next line, with the line break the text had
  in front of it (on the marker line it would be the task's text). So is a task without text in front of its first
  block (Turn into task list on a heading). Read back, that `- [ ]` line is the task item's head: its blocks keep their
  bytes when the item is printed again (an empty heading `# `, a setext underline) and the caret maps into them.
  An empty `<details>` body is written as a blank line between the tags. An item whose first block is a list whose
  first item is empty, where the markers on its line would be a thematic break (`- - - ` with three levels), starts
  that list on the next line (`-\n  - - `).
- **Undo grouping**: a WYSIWYG insertion or deletion inside a run of repeated characters joins the previous typing
  step when any of its equivalent positions touches it (the printer's minimal diff does not follow the caret).
