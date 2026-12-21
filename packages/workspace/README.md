# @gitedit/workspace

The workspace core (D-18): repo configuration, the page tree, the link index, the `WorkspaceEdit` planner, applier
and undo, asset placement, the watch pipeline, recovery drafts, folder index and quick-open data. Runs in the
workspace worker. **Status: implemented and tested: config reading and writing, the tree, the link index and link
rewriting, every `WorkspaceEdit` planner with the applier, journal and undo (including `textEdits` for the fixes of
Checks), asset planning, the watch pipeline, drafts and `openWorkspace`. Not done: FR-ASSET-05 (image processing on
paste) and FR-ASSET-11 (strategy migration).**

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/config.ts` | `RepoConfig`, `DEFAULT_REPO_CONFIG`, `REPO_CONFIG_PATH` (`.gitedit/config.yml`), `UserRepoOverrides`, `mergeWithDefaults`, `resolveConfig`, `parseRepoConfig`, `resolveConfigText`, `setSpacesInConfigText` (keeps comments). The limits of the file (below): `MAX_CONFIG_FILE_BYTES`, `MAX_CONFIG_LIST_ENTRIES`, `configFileTooLarge`, `resolveOversizedConfig`. `src/config/io.ts` reads the file (`readConfigText`, `loadResolvedConfig`), `src/config/yaml.ts` parses it as YAML in time that grows with its size, `src/config/limits.ts` holds the two numbers without any import, for the hosts |
| `src/tree.ts` | `TreeNode` (`page`, `folderPage`, `plainFolder`, `assetFolder`, `asset`), `TreeSnapshot`, `TreePatch`, `applyTreePatch`, `labelCollator`, `parseOrderFile`, `buildTree`/`diffTrees`, `TreeRow`, `flattenTree` (the rows the page tree shows), `displayPath` (a page's file or `folder/`, for tooltips and the filter), `isShownInTree` (diagram files show while assets are hidden, FR-DIO-01) |
| `src/edits.ts` | `FileOp`, `EditCause`, `EditRequest` (create, createChild, rename, move, reorder, duplicate, delete, convert, asset insert, `createFile` for "New diagram" FR-DIO-03, `convertDiagram` for FR-DIO-06, config, restore, `textEdits` for the fixes of the checks in several files, FR-CHECK-08/09), `WorkspaceEdit` (all file ops + link rewrites as one change set), `PlannerContext`, `planEdit`/`invertEdit`, `PreflightResult`, `AppliedEdit`, `EditApplier`; `diffTextEdits` (edits between two texts, one per changed region: a Myers line diff narrowed to the characters, so text between two changes keeps its offsets; used for `write` ops' `openDocumentEdits` and by the app wherever a change is known only as texts, FR-CHECK-03) |
| `src/links.ts` | `LinkTarget`, `Backlink`, `BrokenLink`, `resolveHref`, `LinkIndex`, `createLinkIndex`, `relativeLinkTo`, `brokenLinkFix` |
| `src/assets.ts` | `assetFolderFor`, `planAssetPath`, `pageLocalAssets`, `pastedImageName` |
| `src/watch.ts` | `WorkspaceChange`, `createEchoRegistry` (suppresses our own writes: a page write's entry lives while the write runs and 5 s after it, and an apply's or undo's entries until it ended (`hold`), however slow the disk), `createWatchPipeline`, `decideOpenFileReaction` (an open file `changed` on disk, with its blob OID, or `deleted`; the app takes the change, D-36; a file another program holds for a moment is not deleted) |
| `src/drafts.ts` | `DraftService`, `DraftRecovery`, `createDraftService`: the drafts earlier versions kept (nothing writes drafts since D-36, and writing a page leaves them alone): 3-way `reconcile`, `discard`, `list` with each draft's base blob for the recovery review (D-28) |
| `src/workspace.ts` | `Workspace` (the worker-side facade), `GitPort`, `WorkspacePorts`, `OpenedFile`, `SaveResult`, `FolderIndexData`, `QuickOpenItem`, `DocsRootCandidate`, `DocsRootPreview`, `openWorkspace`, `listDocsRootCandidates`, `previewDocsRoot` |
| `src/pageReader.ts` | `PageReader` (a page's `PageStructure` for the indexes and page edits, refused past the parser's limits; #186), `localPageReader` |
| `src/testing.ts` | `buildTreeSnapshotFromSpec` (tests and mocks) |
| `src/tree/public.ts` | The helpers of the workspace core the package root re-exports beyond the files above: tree navigation, listing, loading, page metadata, folder index, config file I/O, user state, `merge3`, and the path helpers `isMarkdownPath`, `isAssetPath` and `isUnder` |

Invariants: every file write goes through `@gitedit/text` `encode()` (except the `write` op, which replaces a file's
bytes exactly: FR-GIT-09 restores whose line endings, BOM or encoding differ, and binary files; a restore reads the
version as a checkout writes it, after git's line-ending conversion and smudge filters, NFR-10); every multi-file
change is one `WorkspaceEdit` with a preflight (stale-plan check via content hashes, `STALE_PLAN`) and an inverse for
undo; moves use `git mv` semantics so history follows (also for staged-new pages, planned as untracked moves).

Applier options (stage 2): `retryDelaysMs` retries renames and deletes that failed with a retryable `IO_ERROR` /
`LOCKED` (Windows sharing violations after the file system's own ~1 s of retries; default 100-2000 ms backoff).
`undoBytesLimit` (default 128 MiB) bounds the bytes of deleted files kept in memory and in the journal for undo when
they go to the OS trash: smallest files first, the rest is reported in `AppliedEdit.warnings` ("restore them from the
trash"); without a trash every byte is kept. Plans warn with `unreadable-pages` when pages that are not UTF-8 text
could not be checked or rewritten.

**`.gitedit/config.yml` is the repository's own text**, read without being asked, so what it can cost is bounded:

- **Size.** A file of more than a megabyte (`MAX_CONFIG_FILE_BYTES`) is not used. `loadResolvedConfig` reads it with
  `readMany` and `maxBytes` of the limit and one byte, so no host hands over more; `resolveConfigText` applies the same
  limit to a text it is given. The result is the defaults with the user's overrides and one diagnostic of severity
  `error`. A change to such a file (`setSpacesInConfigText`, `setConfigScalarInText`, `readConfigText`) throws
  `CONFIG_INVALID` and overwrites nothing.
- **Lists.** `spaces`, `include`, `exclude`, `pages.folderPageFiles` and `git.protectedBranches` are used up to
  1,000 entries each (`MAX_CONFIG_LIST_ENTRIES`; an entry counts by its place). The first entry over the limit gets a
  `warning`, the rest is left out.
- **Globs.** `include` and `exclude` are matched by `compileGlobs` of `@gitedit/platform`, never by a regular
  expression made of them (`createFileFilter` in `src/tree/build.ts`, which the page tree and the checks worker use).
  A glob that is not read the way its writer may expect (round brackets as a group, a `\` before a letter, more than
  1,024 characters) gets a `warning` (`globWarning`). The patterns of both lists together have 16,384 characters,
  `include` first: the first pattern that does not fit gets a `warning`, and it and the patterns after it only stand
  for the path written exactly like them. picomatch is still used for the globs the app writes itself (the watch
  pipeline's ignores, the default `exclude` in `src/tree/docsRoot.ts`), which no repository can change.
- **YAML.** `parseConfigYaml` (`src/config/yaml.ts`) turns the parser's own check for a key written twice off (it
  compares every key with all keys before it) and makes the same check with one index per mapping; the lines of
  diagnostics are found through that index (`pairWithKey`); a file with more than 100 aliases is an error, because
  turning an alias into a value looks through every anchor. The values are made by `configYamlValue`, not by the
  library's `doc.toJS()`, whose guard against aliases that multiply walks the file for every alias inside an
  anchored value (128 KB with 50 nested anchors: 10.8 s, now 0.3 s); a problem with the aliases is an `error` with
  its line. So is a file with more than 64 levels of mappings and sequences inside one another (a megabyte of `[`
  used up the stack in the library), and a key that is itself a mapping or sequence of more than 4 levels or that
  stands behind more than 100 anchors (half a megabyte of `&a [b]: 1` lines took 11 s). For the texts measured, a
  megabyte takes between 0.5 s and 11 s and up to 1.1 GB of memory (the slowest found is a key of tagged values
  inside three more keys, which the library prints once for each of them), with mistakes or without: the
  library made an error object for each mistake, 13 s and more than 2 GB for a megabyte of them, which ends a
  worker. The
  reader ends at the mistake after the hundredth, with one error that says so, and makes a hundred warnings and
  one that says there are more; all of them become diagnostics (`MAX_CONFIG_YAML_ERRORS`; when keys written twice
  stand beside other errors, the first 100 and one line that counts the rest). Of the notes about keys that no
  setting has, which a megabyte holds a hundred thousand of, the first 100 are said and one more counts the rest
  (`MAX_CONFIG_NOTES`). What is said is bounded in length as well: a message quotes the first 80 characters of a
  value and names a list or a mapping by what it is (`MAX_CONFIG_QUOTED`), and a line of the YAML reader and a
  pointer have at most 200 characters (`MAX_CONFIG_SAID`). A message quoted a value whole before, and a file may
  name one value in a hundred places: a megabyte text as the root of 99 spaces gave diagnostics of 583 MB, which
  go to the window with the config. (The config still keeps the value of a key that no setting has, so a value
  that the file names in a hundred places goes to the window a hundred times: 97 MB for a megabyte, which the
  limit of 100 aliases bounds.) And the reader ends where the `%TAG` and `%YAML` lines before the document have
  more than 1,024 characters together, or a million when counted once for the document and once for every tag in
  it: the prefix of a `%TAG` line became the name of every tag written with its handle, so that 64 KB with
  a third of it as the prefix took one to two minutes and a megabyte with a prefix of 16,000 characters 11 s and
  more than 2 GB, and every such line was looked at for every tagged value in a key that is a list or a mapping
  (6,000 lines and as many values, 104 KB: 9 s) and its handle written out for each (behind a handle of 1,010
  characters, a megabyte of tags in one key: 7 s, 2.8 GB and a key of 508 MB for the window; 256 KB of keys of 17
  tags: one minute, a megabyte of them: 20 minutes), without a mistake in the file.
  The reader itself is `@gitedit/markdown`'s (`src/yaml.ts` there), which reads a
  page's front matter in the same way.
- **Folder pages.** The tree build looks a file's name up in the order of `pages.folderPageFiles` once per file,
  instead of trying every name on every folder; a name listed twice counts once.

The diagnostics of `config.yml` (`ResolvedConfig.diagnostics`) reach the app's `WorkspaceService` config, but no
screen shows them yet: a config that is not used, or a list that was cut, changes the page tree without a message.

**The start of every page is somebody else's text too**. The tree reads the first 64 KB of every page of a
repository when it opens (`META_HEAD_BYTES`, `extractPageMeta` in `src/tree/meta.ts`), so what one page can cost
there is bounded:

- **Lines.** No line is read by a regular expression that takes the square of its length. A heading or a front
  matter value with 64,000 spaces between two letters took 1.6 to 3.4 s (a lazy `(.*?)` before `[ \t]*$`, expressions
  without `^` that start again inside every run of spaces, `(.*)$` after a repeat on a line that ends in U+2028); the
  key and value of a flat line, a value's comment, an ATX heading, its closing `#` and the start of a code fence are
  read by loops now (`matchFlatLine`, `stripFlatComment`, `matchAtxHeading`, `stripClosingHashes`, `matchFenceOpen`),
  which give what the expressions gave for every line (`test/tree-meta-lines.test.ts`, `test/tree-meta-time.test.ts`).
- **Titles.** A heading becomes a title by going through the Markdown parser, which strips its inline markup, and the
  parser's time for one run of inline text grows with the square of its length for some texts (32,000 characters of
  `*_` in a heading: 8 s). The tree hands it at most 256 characters of a heading (`MAX_TITLE_SOURCE`; a surrogate
  pair is not cut in two), which costs a few milliseconds at most, and shows `…` when text was left out: **the
  tree's title of a heading with very much text is its first 256 characters**. What makes a real heading long is
  mostly not text, though: the addresses of badges, of a logo, of a link. A heading of more than 256 characters is
  therefore shortened before the cut (`shortenTitleSource`, one pass, no expression): the address of a link or
  image becomes `#`, HTML tags and comments become `<b>` (one for tags without anything between them), and a code
  span, `<https://…>` and a character after a backslash stay as written. A README whose first heading holds three
  badges keeps its title that way; cut in the source text, it was shown as Markdown source. **The pass decides
  what is a link, HTML or a code span as the Markdown parser does** (its rules for an address and its title, for a
  tag and its attributes, for `<name@example.org>`; a `]` with the last `[` that waits for one; no link inside a
  link), so `Map<String, List<Integer>>`, `[1](see below)` and `a <b, c> d` keep their text. Where the parser
  tried a `<` or a `](` and gave up, a link or tag that starts before the character it gave up at is kept as
  written, and so is the rest of a heading behind a web address that is written out with a `[`, `]`, backtick or
  backslash in it and from a `$` on that may open math (in `$a<b>c$` and `$f[i](x)$` all is the formula; a `$`
  without another one behind it opens none, so `Price $5` before badges changes nothing): the parser reads in the
  shortened heading what it reads in the heading itself
  (`test/tree-meta.test.ts` holds the two against each other for generated headings). A cut can still end inside
  markup (`**bold` without its end), which then shows as written, and a heading without any text is no title (the
  next heading is). The front matter
  `title` is not cut. `META_SCANNER_VERSION` is `meta-3` since then, so cached
  titles are read again. And only the first 32 headings of a page that have markup go to the parser
  (`MAX_PARSED_HEADINGS`): a call costs about 40 µs however short the heading, and 64 KB hold 10,000 headings of markup
  alone (`# <a>`, each followed by the next because it has no text), half a second for one page. Headings after
  these lose their markup by the expressions of `stripInlineLocal`, as every heading the parser reads as empty does.
- **Front matter.** Front matter that is more than flat `key: value` lines goes to the YAML parser, whose own check
  for a key written twice compares every key with all keys before it: the 12,000 short keys that fit into 64 KB took
  about a second. The tree reads it with `@gitedit/markdown`'s reader (`readYamlValue`), which makes that check with
  one index per mapping, refuses a front matter of more than 100 aliases, counts aliases that multiply in one walk
  (100 aliases inside 50 nested anchored values: 6 s for one page with the library's own count) and reads every
  text as plain YAML 1.2. It also refuses front matter with more than 64 levels of mappings and sequences inside
  one another (thousands of levels, which fit into 2 KB, used up the stack and could end the process) and a key
  that is itself a mapping or sequence of more than 4 levels (keys inside keys 300 deep, 600 characters: 2 s for
  one page). The library's own time is left: 0.5 to 11 ms per KB for the texts measured, with mistakes or without
  (the reader ends at the hundred and first; front matter with a mistake every two characters took 17 ms
  per KB before), and without `%TAG` lines that multiply what every tag costs (the reader ends where the
  directives of one document have more than 1,024 characters, or a million when counted for every document and
  every tag they apply to). So the tree hands the reader at most 8 KB (`MAX_FULL_PARSED_FRONT_MATTER`;
  about 50 ms for the worst such page found without a directive, a key of tagged values inside three more keys,
  and 0.1 s with 128 `%TAG` lines before the 975 tags they may stand before): lines of `key: value` are read by
  the tree's scanner at any length, and **longer front matter that is more than such lines gives the tree the
  values of the
  lines before the first other line**. A refused front matter gives the tree no values, as an invalid one always
  did, so the page is listed by its heading or file name.
- **The link index** (`indexLinks` in `src/core/workspaceImpl.ts`) reads whole pages. A page the Markdown parser
  throws on (it runs out of stack on thousands of nested quotes) is in the index without links and headings,
  and the pages after it are indexed all the same: one such page ended the pass before, and the app's worker waited
  30 s for the pages the pass had not reached.
- **Every reader of a whole page** (the link index, link rewrites and title changes of page edits, the links of a
  written page) asks a `PageReader` (`src/pageReader.ts`, `OpenWorkspaceOptions.pageReader`) for its structure. The
  app's reader parses in a worker that is ended when a page takes too long (#186); the default,
  `localPageReader()`, parses in the calling thread within the length and nesting limits of `@gitedit/markdown`. A
  refused page is indexed like a throwing one, and a page edit that would rewrite its links warns that they were not
  checked or updated.

## Layering

Depends on `@gitedit/platform`, `@gitedit/text`, `@gitedit/markdown`, `@gitedit/git` (types and `GitPort` only),
`ignore`, `picomatch`, `yaml`. DOM-free and Node-free: all I/O goes through `WorkspacePorts`.

## Requirements

FR-REPO-04 (recent data), FR-REPO-05, FR-REPO-06 (docs root in config + local override), FR-REPO-07 (spaces),
FR-REPO-08 (gitignore, include/exclude), FR-REPO-09 (reload, open-file reactions), FR-TREE-01 to FR-TREE-15,
FR-LINK-01 (quick-open data), FR-LINK-02 (link rewriting), FR-LINK-03 (broken links), FR-ASSET-01 to FR-ASSET-11,
FR-GIT-09 (restore as an edit), FR-CHECK-08/09 (`textEdits`: fixes in closed pages), FR-UX-02 (templates),
NFR-02 (5,000-page tree < 2 s), NFR-05 (drafts), NFR-13.

Spike material: `<scratchpad>/workspace/` (`links.mjs`, `fuzzy.mjs`, `gittree.mjs`, `igcheck.mjs`, corpus).
Fixture repository: `node tools/fixture-repo/create.mjs <dest>`.

## Tests

`pnpm --filter @gitedit/workspace test` or `pnpm vitest --project workspace`.
