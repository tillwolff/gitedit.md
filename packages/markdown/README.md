# @gitedit/markdown

The one Markdown parser configuration of the app (micromark + mdast extensions), the block index, per-file source
maps, the front matter fast path and raw-syntax detectors (D-06). Every other package that needs Markdown structure
goes through this package, so the editor, renderer, diff, link index and tree all agree on what a document is.
**Status: implemented** (`PARSER_VERSION` `md-2`).

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/extensions.ts` | `PARSER_VERSION`, `markdownExtensions()` (GFM, YAML front matter, GitHub math, syntax capture), `markdownExtensionsFor(text)`, `fragmentExtensions()` |
| `src/math/` | `micromark-extension-github-math`: `githubMath()` (micromark), `githubMathFromMarkdown()` / `githubMathToMarkdown()` (mdast-util-math compatible nodes, delimiter form in `data.math`), `mathOf(node)` |
| `src/syntax.ts` | records exact link/image/reference/definition sub-ranges (`data.syntax`, offsets relative to the node start) |
| `src/parse.ts` | `parse(text, { rawSyntax })` → `ParsedDocument` (mdast + block index + front matter + raw ranges), `parseTree`, `classify`, `rangeOf` |
| `src/normalize.ts` | position quirk normalization (definition/setext overlaps, position-less autolink literals, placed by reading their text once: `placeRun`, no regular expression) |
| `src/alerts.ts` | `detectAlert` / `alertTypeOf` (GitHub semantics: the marker alone on its line) |
| `src/tasklist.ts` | guard for task checks outside a list item's first paragraph (`-⏎[ ] x` stays the paragraph `[ ] x`; never asserts in development builds) |
| `src/text.ts` | `plainText`, `headingText`, `headingSlugText`, `slugify`, `createSlugger` (github-slugger, `-1`/`-2` dedupe) |
| `src/emoji.ts` | shortcode helpers with an injected table (`scanEmojiShortcodes`, `replaceEmojiShortcodes`, `findEmojiShortcodes`, `transformEmoji`) |
| `src/sourcemap.ts` | `buildSourceMap` (links, images, definitions, autolinks, HTML `href`/`src`/`srcset`, headings, footnotes), `extractHeadings`, `normalizeLabel`, `percentDecode`, `decodeCharacterReferences` |
| `src/rawsyntax.ts` | detectors (MkDocs, Docusaurus, Hugo, Liquid, MDX, wiki links, HTML comments, DocFX), `RAW_SYNTAX_PROFILES`, `resolveRawSyntaxDetectors`, `detectRawSyntax` |
| `src/fence.ts`, `src/frontmatter.ts` | `locateFrontMatter`, `scanFrontMatter` (flat-key fast path), `readFrontMatter` (yaml fallback), `extractTitle`, `titleFromDocument`, `fileNameTitle` |
| `src/frontmatter-edit.ts` | `parseFrontMatter` (key order, key/value/line ranges), `editFrontMatter` (byte-exact set/add/remove of one key) |
| `src/yaml.ts` | the one reader for the YAML of a repository (front matter, YAML examples, `.gitedit/config.yml`): `readYamlValue` and `yamlDocumentValue` (a value or a problem, never thrown), `parseYamlDocument`, `parseYamlDocuments`, `checkYamlDocument`, `firstYamlError`, `pairWithKey`, `REPOSITORY_YAML`, `MAX_YAML_ALIASES`, `MAX_YAML_DEPTH`, `MAX_YAML_KEY_LEVELS`, `MAX_YAML_ERRORS`, `MAX_YAML_DIRECTIVES`, `MAX_YAML_DIRECTIVES_IN_FORCE`, `MAX_DUPLICATE_KEY_ERRORS` |
| `src/incremental.ts` | `reparse` (block-window incremental parse, identical to `parse()`), `reparseWindow` (the window only, for md-bridge) |
| `src/regions.ts` | `reparseRegions` (one window per group of separate edits, the blocks between them reused; identical to `parse()`; the page diff of long pages) |

Conventions: offsets are UTF-16 offsets into canonical LF text from `@gitedit/text`. `parse()` never throws;
problems become `diagnostics` (e.g. `frontmatter-invalid-yaml`).

### Math (FR-MD-05, IMPLEMENTATION 3.5, Q-29)

GitHub's rules: `$` opens when not followed by whitespace and not preceded by an alphanumeric, closes when not
preceded by whitespace and not followed by an alphanumeric (the first `$` after the opener decides); same line;
`\$` never delimits; `` $`…`$ `` has priority (a `$` before a backtick never opens `$…$`); a paragraph that opens and
closes with `$$` is display math (`math` node, may span lines); `$$…$$` inside text is inline math; ```` ```math ````
stays a `code` node (block kind `math`). Our differences: backslash escapes stay in the value, math wins over
emphasis/links/code spans that start inside it, math works in lists and link text. Rule table: `test/math.test.ts`.

### Node data added by the parser (no new node types)

- `inlineMath.data.math` / `math.data.math`: `{ form, open, close, inner }` (`form`: `dollar`, `double-dollar`,
  `dollar-backtick`, `display`). `hName`/`hProperties`/`hChildren` match mdast-util-math.
- `link|image|linkReference|imageReference|definition .data.syntax`: `{ text, dest, angle, title, ref, label,
  resource }`, each `[from, to]` relative to `node.position.start.offset`.
- `ParsedDocument.raw` (raw ranges) and `BlockEntry.rawDetector` (block fully covered by a block raw range); block
  kinds stay the CommonMark kinds.

### Known upstream quirk worked around

micromark-extension-frontmatter 2.0: a *failed* front matter attempt (a document starting with a `---` thematic
break and no closing fence) disables lists and block quotes for the rest of the document. `parse()`/`parseTree()`
only enable the construct when `locateFrontMatter` finds a complete block; use `markdownExtensionsFor(text)` if you
call `fromMarkdown` yourself.

Parse time must grow with the length of the page (`test/perf-bench.test.ts`: 4× the text, under 6× the time). Two upstream
causes made it quadratic (a 10,000-line page ~1 s, a 50,000-line page 12 s; NFR-04): `micromark-util-edit-map` 1.0.0
copied the whole event list on every container close and lazy line (patched: `patches/`, `patchedDependencies` in
`pnpm-workspace.yaml`; drop the patch once a release fixes it), and `mdast-util-from-markdown` before 2.1 spliced
every list item into the document's events (hence `^2.1.0`).

### What somebody else's page can cost (R3-14)

`scanFrontMatter`, `readFrontMatter` and `extractTitle` read the start of every page of a repository (the page tree,
quick open, the folder listings), and a page is text somebody else may have written. The first two points are about
that start, the last two about every reader of a page (`parse()` as well). What the Markdown parser itself takes for
a whole page of certain characters is not bounded here (R3-15, open: `docs/security/web-review-brief.md`).

- **Lines.** The front matter scanner trims a value with a loop (`trimEndBlank` in `src/linescan.ts`), not with
  `/[ \t]+$/`: from every space of a run that does not reach the end of the value, that expression walked to the end
  of the run, so one value of 64,000 spaces between two letters took 0.8 to 3.4 s, plain, quoted or in `[ ]`. The
  title scanner tests the end of a code fence with a loop as well (`closesFence`) instead of building an expression
  with the fence's length for every line inside it. The expressions left in `src/frontmatter.ts` and `src/fence.ts`
  start with `^` or have a fixed length, and none has two neighbouring repeats over the same characters
  (`test/linescan.test.ts` holds the loops against the old expressions, `test/frontmatter-time.test.ts` the times).
- **YAML.** Front matter that is more than flat `key: value` lines goes to the `yaml` library, and so does every
  front matter in `parse()` and `parseFrontMatter`. The library's check for a key written twice (`uniqueKeys`) holds
  every key against all keys before it: 30,000 keys took 7 s, in each reader. `src/yaml.ts` reads with that check off
  and makes it in one walk with an index per mapping (`checkYamlDocument`): the same error (`DUPLICATE_KEY`, "Map
  keys must be unique"), the same values, every other error of the parser unchanged and in its order
  (`test/yaml.test.ts` holds the reader against the library with generated texts). A text with more than 100 aliases
  (`*name`, `MAX_YAML_ALIASES`) is refused, because turning a text into values walks its anchors and aliases for
  every alias (20,000 of each: 6 s). **Nothing else imports the library's `parse`, `parseDocument` or
  `parseAllDocuments` for a text of a repository**; `@gitedit/workspace` (the page tree, `.gitedit/config.yml`) and
  `@gitedit/checks` (YAML examples) read through this file, and `doc.toJS()` is called in it alone.
  Seven more things in the library cost more than the length of a text, or end the program (two reviews of pull
  request 160; the last two are R3-16 and R3-17):
  - Its guard against aliases that multiply (`maxAliasCount`) walks the whole document for every alias inside an
    anchored value: 100 aliases, half of them inside 50 nested anchored sequences, took 6 s for 64 KB. Values are
    made with the guard off, after the same count in one walk (`valueProblem`; `test/yaml.test.ts` holds its answer
    against the library's for eight limits). The walk also refuses an alias inside the value it stands for
    (`a: &a [*a]`), of which the library makes a value that contains itself, and gives an alias without its anchor
    the library's message with its place.
  - The tags `!!omap`, `!!set` and `!!pairs` are resolved in every schema (`!!omap` by holding every key against
    all before it: 2.6 s for 256 KB), and a `%YAML 1.1` line selects the schema in which `<<` copies a mapping.
    **Every text is read as plain YAML 1.2** (`REPOSITORY_YAML`: the `core` schema also after such a line, known
    tags off, and the version said, whatever a caller names: with the library's `next` no `%TAG` handle is ever
    dropped, which the count of the directives below does not expect): a tag of YAML 1.1 is a warning and its
    value the sequence, mapping or text as written.
  - An error object for every key written twice cost more than the check: the first 100 get one
    (`MAX_DUPLICATE_KEY_ERRORS`); `firstYamlError` still looks at every such key.
  - A key that is itself a mapping or a sequence (`? [a, b]`, `{a: 1}: x`) becomes the name of a property, for which
    the library prints it as YAML text: the whole key again for every such key inside it, and with a list of every
    anchor before it. Keys inside keys 300 deep (`? ? ? … a`, 600 characters, far inside the tree's 8 KB) took 2 s,
    500 deep 17 s; a quarter megabyte of `&a [b]: 1` lines 3 s. **When values are made, such a key may have 4
    levels of mappings and sequences** (`MAX_YAML_KEY_LEVELS`) **and 100 anchors before it**; more is refused
    (`RESOURCE_EXHAUSTION`, at the key). A document that is not turned into values (a YAML example for the checks)
    may have any such key.
  - The library builds a document by calling itself for every mapping or sequence inside another one, and so does
    its token parser when it closes them. Thousands of levels (`[[[[…`, 2 KB) use up the stack: an exception in the
    best case, and in Node the end of the process without one, when a regular expression is first run that deep.
    **A text may have 64 levels of mappings and sequences** (`MAX_YAML_DEPTH`): the reader makes the tokens itself
    (the library's lexer, a loop, and its token parser fed token by token, never with more open than the limit),
    counts the levels on them and builds no document of a deeper text. The document it returns for one is empty,
    with one error (`RESOURCE_EXHAUSTION`, where the 65th level starts). Errors are never the library's "pretty"
    ones (a source excerpt per error); no reader used them.
  - The library makes an object for every mistake, with the call stack of the place that found it, and a text can
    be made of mistakes alone (three for every two characters of `k: [-,-,-,…`): a megabyte of that took 13 s and
    more than 2 GB of memory, which ends a worker, and any text of mistakes took six times as long as one without.
    **One text gets 100 error objects and 100 warnings** (`MAX_YAML_ERRORS`). At one error more the reading ends:
    the document is empty and has the errors so far and one more (`RESOURCE_EXHAUSTION`, `… has more than 100 YAML
    errors and is not read to its end`, where that error stands). A stream counts the errors of all its documents
    and is one such document then. A second document of a text that may have one is counted too, without an object
    for its errors, which the library drops, and nothing behind it is read. In the place of one warning more stands
    a warning that there are more, and the text is read as before. The composer's error handler is the one place
    where all errors and warnings pass; the library declares it private, and `test/yaml.test.ts` fails when a text
    of mistakes gets more than 101 objects.
  - A `%TAG` line gives a handle a prefix (`%TAG !e! tag:example.com,2000:`), and the library makes a name for
    every tag written with the handle (`!e!x`): the whole prefix and what follows the handle, as a text of its own
    for every value. So a few characters become a name as long as that line, without any mistake: a megabyte with a
    prefix of 16,000 characters took 11 s and more than 2 GB. And names of more than 16,383 characters are looked
    up in time that grows with the square of their number (the engine tells such names apart by their length
    alone): 64 KB with a third of it as the prefix took one to two minutes, 96 KB seven (R3-17). The handles cost
    as well, each one, in two more ways. Where the library prints a key that is a mapping or a sequence (above), it
    looks through all handles and their prefixes for every tagged value in the key: 6,000 `%TAG` lines before a key
    of 6,000 tagged values (104 KB) took 9 s, and 100 lines with prefixes of 1,000 characters 40 s in a megabyte.
    It also writes the handle out for each of those tags, and asks for no form of a handle: behind one handle of
    1,010 characters a megabyte of `[!,!,…]` as a key became a name of 533 million characters (6 to 14 s and 2.6 to
    5.5 GB), and keys printed to one length of more than 16,383 characters were held against
    each other (a settings file of 256 KB: one minute, of a megabyte: 20 minutes).
    And every document of a stream gets its own copy of the handles in force, which after a `%YAML 1.1` line stay
    in force for every document that follows: 6,000 `%TAG` lines before 6,000 documents (98 KB) took 15 s and
    2.3 GB.
    **The directives (lines that start with `%`) of one document may have 1,024 characters together**
    (`MAX_YAML_DIRECTIVES`, each counted without the comment behind it; a real document has one or two, of a few
    dozen characters). At the directive that is one too many the reading ends as at one error too many: the
    document is empty and has the errors up to there and one more at that directive (`RESOURCE_EXHAUSTION`, `… has
    directives (lines that start with %) of more than 1,024 characters for one document and is not read past
    them`). A directive behind the second document of a text that may have one is not read at all, as the library
    does not read it. **Counted once for every document they are in force for and once for every tag in it, the
    directives of a text may have a million characters** (`MAX_YAML_DIRECTIVES_IN_FORCE`; the error is at the
    document that takes them over it, `… has directives (lines that start with %) of more than 1,000,000
    characters, counted for every document and every tag they apply to, and is not read to its end`). That is what
    the library pays for them: a copy for every document (directives of 1,021 characters took 7 s and 1.9 GB
    before a megabyte of `---` lines), and for every tag a name with the prefix and, in a key, the walk of all
    handles and the handle written out. Counted is what the library keeps at most, a directive for every document
    behind it up to the first that another directive follows, and every tag, also outside a key. So one
    `%YAML 1.2` line can stand before 111,111 documents or before a document with 111,110 tags, a `%TAG` line of
    30 characters before 33,000 tags, and the 1,024 characters that one document may have before 975. A text
    without a directive is not counted. The tags are counted on the tokens (`tagsOf`), before a document is made
    of them: a megabyte of tags behind a long handle is refused in the time of its tokens (3 s, 0.6 GB). Inside
    both limits the directives add up to 0.1 s to a text of any length (128 `%TAG` lines before 975 tags in a key
    inside three more keys: 0.1 s for 8 KB, against 50 ms without the lines; a megabyte takes what it takes
    without them).
  What is left is the library's own time and memory, which grow with the text and not faster. For the texts
  measured: 0.5 to 11 ms per KB, with mistakes or without (a megabyte: 0.5 to 11 s and up to 1.1 GB). The slowest
  and largest text found has no mistake and no directive, a key of tagged values inside three more keys
  (`{{{{[!,!,…]: 1}: 1}: 1}: 1}`, 8 to 11 s), which the library prints once for every key it stands in; without a
  key it is `k: [:,:,:,…]` (4.5 s and 0.9 GB). The readers that are not asked for bound what they hand over: the
  page tree 8 KB of front matter, the config file a megabyte. `parse()` hands the reader a page's front matter
  whole, like the rest of the page to the Markdown parser: what one page may cost a full parse is R3-15.
  Another package reads through `readYamlValue` or `yamlDocumentValue`, which return the value or a problem
  (message and place); `parseYamlValue`, which throws the library's errors, is for this package and not exported.
  Two things differ from the library. The place of a key written twice is the key itself; the library names the end
  of the line before it when the key before has no value, so the line of such an error is now the key's line. And
  for a text with a doubled key next to another mistake, the first error named can be the other one of the two in a
  few shapes (`firstYamlError` says which). A third thing differs for a text with more than 100 errors, which is
  not read to its end: it has no partial document (the front matter form shows its first error and no entries), no
  key written twice is looked for in it, and when the errors of a second document take it over the hundred its
  error says that, where the library's says that there is a second document. The same holds for a text with more
  directives than the two limits above allow, which the library reads.
- **A long address.** The literal autolinks the GFM transform makes (`<www.a…`, `_a@b.c_`) have no position;
  `normalizePositions` finds each one's text in the source again. It built a regular expression from that text, and
  for a text of some 16,000 characters the engine refuses to compile one (`SyntaxError`: "Stack overflow", "Regular
  expression too large"): **`parse()` threw on a page with one long address**, for every reader of that page. The
  expression was also run to the end of the page for every link that is not in the source as it is shown (`&amp;` in
  the source), and the next located link was looked for from each one in turn: 3 s for 16,000 of them in one
  paragraph. The stretch between the neighbours is read once now (Knuth-Morris-Pratt), as the parser reads text: a
  backslash escape and a character reference (`&amp;`, `me&#64;example.org`, `&commat;`) are the character they
  stand for. So a link that is written with a character reference **is found at its place** (before, it got an
  empty place, and typing next to two such addresses in one paragraph printed them anew, with `@` for `&#64;`).
  The read is for the whole text that the transform split, links and the texts between them together (`placeRun`),
  not for each address alone: **a link is where it stands in that text**, also when the same address stands before
  it without being a link (`docs/me@example.org, me@example.org` has one link, the second; a search for the address
  found the first, and typing in that paragraph printed the line anew). A run that is not the split of one text,
  which only a tree that other code made can hold, is searched link by link (`findEscaped`): a text that is not
  there is looked for once, and one run may cost 64 times its length (`SEARCH_BUDGET_FACTOR`); past that, the
  links behind get the empty place of an unlocated one. 16,000 `&amp;` addresses in one paragraph: 25 ms. Where
  the results differ from the expression's, they are the right ones now (after an escaped backslash, `\\_a@b.c`;
  `test/normalize.test.ts`, which holds every place against the parser's own for generated texts, and
  `test/reference-addresses.test.ts` of `@gitedit/md-bridge` for the editor).

## Layering

Depends on `@gitedit/platform`, `@gitedit/text`, micromark/mdast packages, `github-slugger`,
`decode-named-character-reference` and `yaml`. No DOM, no Node. Runs in the markdown worker, the workspace worker
and tests. Emoji tables are injected (gemoji's `nameToEmoji` lives in `@gitedit/render`).

## Requirements

FR-MD-01 (CommonMark + GFM), FR-MD-02 (alerts, footnotes, heading anchors, emoji helpers), FR-MD-03 (front matter),
FR-MD-05 (math syntax, GitHub rules), FR-MD-11 (unknown syntax kept), FR-MD-12 (custom raw detectors), FR-EDIT-13
(front matter edits), FR-EDIT-14 (raw blocks), FR-LINK-02, FR-LINK-03 (source maps for link rewriting and checking),
FR-TREE-03 (titles), NFR-01 (fidelity corpus), NFR-03. IMPLEMENTATION 3.4, 3.5, 3.8.

## TODO

- [x] `parse()` with block index, front matter, alerts, Mermaid, tables, lists
- [x] GitHub-compatible math extension (`$...$`, `$$...$$`, `` $`...`$ ``, ```` ```math ````) replacing the placeholder
- [x] Footnotes, emoji shortcode helpers, heading anchors via `github-slugger`
- [x] `buildSourceMap` / `extractHeadings` (links, images, definitions, autolinks, HTML attributes, headings, footnotes)
- [x] `detectRawSyntax` for MkDocs, Docusaurus, Hugo, Liquid, MDX, wiki links, HTML comments, DocFX; profiles (Q-10)
- [x] `scanFrontMatter`, `readFrontMatter`, `parseFrontMatter`, `editFrontMatter`, `extractTitle`
- [x] The front matter and title scanners read a line in time that grows with its length (R3-14)
- [x] One YAML reader whose time grows with the text, for front matter and every other YAML of a repository (R3-14)
- [x] `parse()` does not throw on a long literal autolink, and places such links in one pass (R3-14)
- [x] `reparse` (incremental, block granularity) with a property test against full `parse()`
- [x] `reparseRegions` (separate windows for changes far apart, e.g. a moved section; NFR-04) with a property test
      against full `parse()` and counted parse work (`test/regions.test.ts`)
- [ ] Lint rule "GitHub renders this math differently" (Q-29) — belongs to the lint package/rules; `data.math` has
      what it needs
- [ ] Incremental raw-syntax detection (today `reparse` re-runs the detectors over the whole document, ~0.5 ms)
- [ ] Bump `PARSER_VERSION` whenever output changes (cache invalidation; `md-4` since R3-14)

## Tests

`pnpm vitest run --project markdown`: math rule table, totality over all 652 CommonMark spec examples (plus a
math-injected variant and fuzzing) with position sanity checks, source-map exactness (angle brackets, `%20`, titles,
nested brackets, HTML attributes, CRLF through the codec), front matter scanner vs `yaml.parse` (property),
byte-exact CST edits (property), titles (fast path vs full parse, property), what the start of a page can cost
(`test/linescan.test.ts`, `test/frontmatter-time.test.ts`), the YAML reader vs the `yaml` library (property) and its
times (`test/yaml.test.ts`), the place of literal autolinks vs the old expression (property) and long addresses
(`test/normalize.test.ts`), raw detectors, incremental reparse (one window and
separate windows) vs full parse (property) and a performance report (`test/perf-bench.test.ts`).
