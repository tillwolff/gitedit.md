# @gitedit/checks

Document checks for the Problems panel, the editor underlines and the status bar entry (D-33): the problem model,
the rule catalogue and every rule, Markdown-aware prose extraction, `.gitedit/checks.json` and
`.gitedit/dictionary.txt`, anchoring problems through edits, and fix/autofix planning. Pure functions over page
text; the checks worker (`packages/app/src/workers/checksCore.ts`) reads pages, builds the spelling engine with
`createSpellingEngine` over `@gitedit/spell` dictionaries, lints grammar with Harper (`@gitedit/checks/harper`, D-56)
and calls `checkPage` per page. **Status: implemented and tested (all 36 rules, config, extraction, anchoring,
autofix, the spelling engine, the grammar layer; real en-US / en-GB / de-DE / de-CH dictionaries and the real Harper
binary in the tests); the worker, host calls and UI live in other packages.**

## Responsibilities

| Export | Contract |
| --- | --- |
| `Problem`, `Fix`, `TextQuote`, `ProblemAction`, `Severity`, `Category`, `RuleId`, `RuleInfo` (`types.ts`) | The problem model (FR-CHECK-02): rule, category, severity, page, UTF-16 range + text quote, line/column, message (one plain sentence in the app's words), fixes (at most one `autofix`), actions, `data`, `related`. Page-level problems use `0, 0`. |
| `RULES` (`rules/catalogue.ts`) | The 32 rules: id, category, default severity, autofix capability, Settings title and description, `needs` (`all-pages`, `network`). |
| `LIVE_RULES` (`rules/catalogue.ts`) | The rules checked while typing (FR-CHECK-23, D-57): `spelling/misspelled`, `spelling/repeated-word`, `spelling/dictionary-missing`, `terms/glossary`, `safety/conflict-marker`, `safety/secret`. Each reads only the page's own text and costs little; pass them as `CheckContext.rules`. |
| `checkPage(page, ctx, signal?)` (`run.ts`) | All problems of one page, sorted by (from, rule), ids = hash(rule, page, quote, occurrence). `ctx`: config, repository file list, `isPage`, heading slugs of other pages, spelling engine, project words, the "ignore once" store, pre-fetched external link results, inbound link counts (orphans). Honours `ignore` globs, front matter `checks: false` / `checks: { spelling: false, rules }`, `lang`, and `<!-- gitedit-ignore [rules] -->` … `<!-- gitedit-ignore-end -->` regions. `page.doc` may pass an existing parse, `page.markerSize` the page's `conflict-marker-size` (from git). `ctx.rules` limits the check to a set of rules (the others count as off and cost nothing): the result is the full check's problems of those rules, ids included, as long as `terms/glossary` comes with `spelling/misspelled`. Throws `CANCELLED`. |
| `externalUrlsOf(page, config)` | The http(s) URLs the opt-in external link check fetches (no fragments, deduplicated, ignored domains and regions removed); `CheckContext.external` is keyed by exactly these strings. |
| `extractProse(doc, o?)` (`prose.ts`) | Prose blocks and runs with `map` (source offset per character, `map.length = text.length + 1`) and `ends`. Excludes code, math, HTML, URLs, link destinations, front matter keys, definitions, raw syntax, emoji shortcodes, alert markers and spelling ignore regions; joins text across emphasis; soft breaks become spaces. `runSourceRange`, `isVerbatim`, `alignValue` map back to the source. |
| `parseChecksConfig(text)` (`config.ts`) | `.gitedit/checks.json` → `ChecksConfig` + diagnostics (`CONFIG_INVALID` with JSON pointers and lines, unknown keys as info). Accepts comments and trailing commas. Never throws. The lists have limits (below), and a glob that is not read the way its writer may expect gets a warning (`globWarning` of `@gitedit/platform`). |
| `MAX_IGNORE_ENTRIES` (10,000), `MAX_OVERRIDES` (1,000), `MAX_OVERRIDE_FILES` (100), `MAX_TERMINOLOGY_ENTRIES` (2,000), `MAX_AVOID_SPELLINGS` (100), `MAX_AVOID_LENGTH` (100 characters) | How much of the lists of `checks.json` is used (P3 of the review of the round 3 fixes: every entry is looked at for every page). An entry counts by its place in the list; the first one over a limit gets a warning ("Only the first 1,000 overrides are used; this one and those after it are left out.") and the rest is left out. The patterns of `ignore` and of all `files` together have 16,384 characters (`MAX_GLOB_CHARACTERS` of `@gitedit/platform`; entries without a wildcard do not count): the first pattern that does not fit gets a warning, and it and the patterns after it only stand for the path written exactly like them. |
| `ruleMatchesKey(rule, key)`, `blocksCommit(config, rule)` | Whether a `rules`-style key (id, id prefix, category) covers a rule; whether a problem of the rule stops a commit (`commit.block`, the summary before a commit: FR-CHECK-21, D-55). |
| `setCommitBlock(text, keys)` | Settings → Checks "Stop commits with a possible secret": sets `commit.block` to `keys` in place (`["safety"]` or `[]`), adding `commit` or `block` when missing; clearing a list the file does not have changes nothing (a missing file stays `null`). `INVALID_ARGUMENT` for unknown rule keys, `CONFIG_INVALID` for files it cannot edit. |
| `effectiveSeverity(config, rule, page, frontMatter?)`, `isIgnoredPage(config, page)` | `'off'` or a severity: `ignore` globs, front matter, the last matching `overrides` entry, `rules` (exact id > id prefix > category), the default. The globs of a config are compiled once for the config object, and the answers for the page asked about last are kept (one page is asked about once per rule). |
| `disableRule(text, rule)`, `addRuleOverride(text, page, rule)` | "Turn rule off for the repository" / "Ignore rule on this page": byte-minimal splices of `checks.json` (comments, order and indentation kept, also comments inside an empty `{}` / `[]`; new JSON like `JSON.stringify(v, null, 2)`; new files end with `\n`). The rule ends up off (only front matter can turn it on again), although `overrides` win over `rules`: `disableRule` also adds a last `{ "files": ["**"], "rules": { rule: "off" } }` entry when an override sets the rule, its prefix or its category; `addRuleOverride` extends the last entry for exactly the page, or adds a new last entry when a later entry would still turn the rule on there. Throw `CONFIG_INVALID` for files they cannot edit. |
| `CHECKS_CONFIG_STARTER`, `PROJECT_DICTIONARY_STARTER` | What Settings > Checks "Create file" writes: `checks.json` with only `"version": 1` (formatted like the writers' new files), `dictionary.txt` with one comment line. `CHECKS_CONFIG_PATH` / `PROJECT_DICTIONARY_PATH` have literal types, so shells can allow exactly these files. |
| `MAX_CHECKS_FILE_BYTES`, `checksFileTooLarge` | Neither checks file is used beyond a megabyte (review R3-9: they are the repository's own files and are read before every check). The worker measures the file as it is stored; `checksFileTooLarge(text)` is the same question for a text (Settings > Checks hands the stored size on instead, where it knows it: a file saved with CRLF or as UTF-16 is larger than its text). `MAX_CONFIG_DIAGNOSTICS`: `parseChecksConfig` says at most 100 problems and 100 notes about one file, and in one more line each how many it left out. |
| `wordListSize` | The words of a parsed project dictionary (every section, a word once per section): Settings > Checks "128 words". |
| `parseWordList`, `addToWordList`, `removeFromWordList` | `.gitedit/dictionary.txt`: one word per line, `#` comments, `[de-DE]` sections (words before the first header apply to every language). Adding inserts one line at its sorted place (case-insensitive, then code point); removing deletes lines; nothing else changes. |
| `quoteAt`, `quoteHolds`, `reanchor(p, edits, nextText)` (`anchor.ts`) | Text-quote anchors (32 units of context). A quote holds at a range when the exact text is there and so is its context up to the nearest whitespace on each side (through a line break to the next line's first character): what decides whether a word is whole, a URL ends there or spaces trail a line. `reanchor` maps through a `TextEdit` batch, then searches the quote within ±2,000 units, only where it holds; `null` = outdated. Typing right next to a problem makes it outdated (undoing the typing brings it back). Fix edits and same-page related ranges move with the problem. |
| `planFix(text, p, i)`, `planAutofix(text, problems)` (`autofix.ts`) | Verified fix edits (the quote must hold at the range, and every touched context character must match), or `null` when stale. Autofix: one normalized, non-overlapping batch for the visible problems, in document order, with the ids fixed and skipped (FR-CHECK-09). An edit can also change the Markdown structure around a problem further away (a `-` line under a paragraph makes it a heading); only a new run sees that. |
| `createSpellingEngine({ load, defaultLanguages?, projectWords?, personalWords? })` (`engine.ts`) | The `SpellingEngine` over `@gitedit/spell` (the worker's and the mock's): `forLanguage(lang)` resolves through the catalogue (`de` → de-DE, `de_ch` → de-CH, `de-LI` → de-CH) and loads each dictionary once with `load(tag)` (`null` = not installed, also when `load` throws); a list (`'en-US,de-DE'`, `Problem.data.lang`) gives a speller set. Dictionaries cache verdicts, quick suggestions and forced case per word; `suggest(word, max, { full: true })` asks for the n-gram phase (not cached). Project words (`'*'`, `de`, `de-DE` sections) and personal words are added with `Speller.add` and removed exactly by `update({ projectWords, personalWords, defaultLanguages })`, `forget(lang?)` (after an install) and `dispose()`. `resolve(lang)`, `missing` (tags requested but not installed), `installed(lang)` (`forLanguage` without adding to `missing`, for F33). One engine per set of spellers: it owns their runtime words. Swiss German: the de-CH dictionary spells ß, so a word is also correct when a spelling with ß for `ss` is (`Strasse`, `gross`, `Schlossstrasse`), and suggestions and forced case come with ss. |
| `grammarInputsOf(page, config, defaultLanguages)` (`run.ts`), `GrammarResults`, `grammarResults(defaults, map)` (`grammar.ts`) | Grammar (FR-CHECK-22, D-56) in two steps, because the checker is asynchronous: the texts of a page to lint (one per prose block, deduplicated; `[]` for ignored, opted-out or non-English pages and when every `grammar/*` rule is off), then their lints as `CheckContext.grammar`, keyed by `grammarKey`. Without `CheckContext.grammar` no grammar rule runs. |
| `grammarText`, `grammarSourceRange`, `grammarDialect`, `grammarRuleOf`, `GRAMMAR_PLACEHOLDER` (`grammar.ts`) | A prose block as one plain text: runs joined, a whitespace or hard-break gap (also in a quote, after a link, or `<br>`) as one space, a footnote reference as nothing, anything else between runs (inline code, math, HTML, an image) as the placeholder `x`, never glued onto a word; ranges map back to the source, `null` when they touch a placeholder or are only spaces away from one. The dialect of a page's first English tag (`en-GB`, `en-AU`, `en-CA`, `en-IN`, else `en-US`; `onlyIfEnglish` when other languages are listed). The rule of a finding's kind (`Spelling` → `null`). |
| `createHarperGrammar({ binary? })`, `HARPER_RULES_OFF`, `harperRuleOff`, `harperMessage` (`@gitedit/checks/harper`) | The `GrammarChecker` over Harper (`harper.js`, its slim WebAssembly binary): one linter per dialect, built on first use; `isLikelyEnglish` for `onlyIfEnglish` texts; results of about 4 million characters kept between calls; yields between texts, `CANCELLED` on abort; `INTERNAL` when the binary does not load. Harper's spell checker and the rules that misfire on technical writing are off (the list documents each). Its own entry, so only the checks worker loads it. |
| `resolvePageLanguages`, `alternatePageLanguages`, `isCheckableWord`, `maskSecret`, `externalKey`, `hash53`, `problemId` | Helpers the worker and the UI share with the rules. |
| `scanConflicts(text, markerLength?, { conflicted? })` (`rules/safety.ts`), `Conflict`, `ScanOptions` | git's conflict markers of a page as `safety/conflict-marker` finds them; the renderer's and the editor's finder too (the app's markdown worker, shared editor and mock), so Read, the Source split preview and Edit show a region as its lines exactly where a conflict is reported (FR-GIT-03, FR-GIT-07). `conflicted` (git lists the file as conflicted): a `=======` or base marker (`\|\|\|\|\|\|\|`) line of the page's length outside fenced code is git's even without its opening marker (a conflict of its own, joined by the next markers in git's order); in other files it stays Markdown. |

## Rules

| id | category | default | autofix | finds |
| --- | --- | --- | --- | --- |
| `link/broken-internal` | links | error | no | Link to a page or folder that does not exist; fixes "Change to <near match>" (same name elsewhere, edit distance ≤ 2, name prefix in the folder, `route` → `route.md`) and "Remove link" |
| `link/broken-anchor` | links | warning | no | `#anchor` missing on this page or another page (only when its headings are known); fix "Change to #<closest slug>" |
| `link/case-mismatch` | links | warning | yes | Link to a page, file or folder that only works on case-insensitive file systems; fix from `brokenLinkFix` (keeps the author's style) |
| `link/missing-image` | links | error | no | Missing image, or missing linked file with an extension |
| `link/undefined-reference` | links | error | no | `[text][label]` / `[label][]` without a definition (shown as plain text), also when `text` has one; never in code, math or HTML, for footnote syntax `[^x]`, brackets around a link, task checkboxes (`- [x][ref]`) or indexing written as text (`a[i][j]`) |
| `link/unused-definition` | links | info | no | Unused or repeated `[label]: url`; fix "Remove definition" (its lines; inside a quote or list item the container's next line moves up into its place, else the whole line goes, prefix included) |
| `link/local-path` | links | error | no | `C:\…`, `\\server`, `file:`, `/Users/…`, `/home/…` (unless that path exists in the repository) |
| `link/outside-repo` | links | warning | no | Relative link climbing out of the repository |
| `link/external-broken` | links | error | no | Opt-in network results: broken (404/410/DNS); timeouts and other errors one level lower, except links the desktop host did not request on purpose (`notChecked`: to this computer, a private network or an ignored domain), which are not reported |
| `link/external-redirect` | links | info | yes | Permanent redirect (301/308, or no code); fix "Change to <new URL>" when the URL is safe where it is written |
| `link/orphan-page` | links | info | no | All-pages runs: no inbound links; folder pages (`README.md`, `index.md`) and `SUMMARY.md` never |
| `spelling/misspelled` | spelling | warning | case only | Word no dictionary of the page language accepts (see Spelling below; words in scripts none of them is written in are not checked); up to 3 suggestions as fixes (label = the word); autofix only for a word standing alone whose one dictionary spelling has mixed case (`github` → `GitHub`), not for plain capitalisation (`grey` → `Grey`) or capitals |
| `spelling/repeated-word` | spelling | warning | yes | `the the`, case-insensitive, only whitespace (one line break, quote prefixes) in between; not the first part of a hyphenated compound (`ein Ein-Euro-Stück`). Autofix only for words that are never correct twice (English `a an the and or of to with for from`, German `und oder für von im am ins zum zur vom beim`; English when the page has no language); the others (`had had`, `that that`, `is is`, `in in`, German articles) get the fix offered, not applied. German pronoun pairs (`ob sie sie mag`, `Haben Sie sie gesehen?`) and article pairs after a comma, a subordinating conjunction or a preposition (`dass das das`, `…, die die Tür öffnet`) are not reported |
| `spelling/dictionary-missing` | spelling | info | no | Page-level, per missing language; action install-dictionary |
| `terms/glossary` | spelling | warning | yes | `terminology` avoid list (all-lowercase entries match any case except the preferred term, others exactly; word boundaries; not in URLs, paths or code); "Change all N on this page" |
| `grammar/grammar` | grammar | warning | no | With `CheckContext.grammar` (Settings "Check grammar and style"), English pages: Harper's findings of kind Agreement, Grammar, WordOrder, BoundaryError, Miscellaneous (`a apple`, `they has`); up to 3 suggestions as fixes where the source is written like the text; none next to inline code |
| `grammar/word-choice` | grammar | warning | no | The same for WordChoice, Usage, Eggcorn, Malapropism, Nonstandard, Regionalism, Typo (`their` for `they're`) |
| `grammar/punctuation` | grammar | info | no | The same for Punctuation, Capitalization, Formatting (`its` for `it's`, a comma after `Instead`) |
| `grammar/style` | grammar | info | no | The same for Style, Readability, Redundancy, Enhancement, Repetition (`and also`) |
| `structure/heading-skip` | structure | warning | no | H1 followed by H3 (the first heading is never reported) |
| `structure/multiple-h1` | structure | warning | no | Every page-level H1 after the first (H1s in quotes or list items and front matter `title` do not count) |
| `structure/empty-heading` | structure | warning | no | Heading without content (image-only headings are fine) |
| `structure/duplicate-slug` | structure | warning | no | Heading whose anchor repeats an earlier sibling's (same parent heading, like markdownlint `siblings_only`: a changelog's repeated `### New` is fine); related: the first |
| `structure/table-columns` | structure | warning | no | Row cell count ≠ header |
| `structure/code-language` | structure | info | no | Fenced code without info string (on the opening fence; never indented code) |
| `structure/invalid-data-block` | structure | warning | no | ` ```json ` / ` ```yaml ` that does not parse (JSON comments, `...` elisions, `{{ }}` templates and empty blocks are fine) |
| `structure/front-matter` | structure | error | no | Front matter that is not valid YAML or not a mapping; missing `frontMatter.required` keys (warning) |
| `structure/bare-url` | structure | info | yes | GFM literal URL or email in prose → `<url>`, only when that is a CommonMark autolink; other emails (`_` in the domain, labels over 63 characters) get `[email](mailto:email)`, not applied by Autofix; `www.` literals without a fix |
| `structure/trailing-whitespace` | structure | info | yes | Spaces/tabs at a line end, never hard breaks, code, math, HTML blocks, front matter or raw syntax |
| `structure/empty-page` | structure | warning | no | Only front matter or whitespace (page-level) |
| `a11y/image-alt` | accessibility | warning | no | Missing/empty alt (HTML `alt=""` is decorative and fine); generic alt ("image", "screenshot", "Bild", …) or the file name as info |
| `a11y/link-text` | accessibility | info | no | "click here", "here", "link", "read more", "more", "hier", "hier klicken", "mehr", "weiterlesen", … |
| `safety/conflict-marker` | safety | error | no | `<<<<<<<` … `=======` … `>>>>>>>` at line starts, seven characters (or the page's `conflict-marker-size` when the caller knows it from git: `PageInput.markerSize`; then a lone marker of that length counts too and shorter runs are text), or more when a whole conflict of that length is in the page, or (its middle line deleted by hand) an opening with one of git's labels and a later closing marker of it, both outside fenced code; each conflict's markers as long as its first, an opening of another length a conflict of its own (a longer one in a conflict's common version is its text when it closes before that conflict's `=======`: the merge base's conflict of a criss-cross merge in diff3 style); one problem per conflict, other markers related; structure findings inside conflicts are dropped. All markers inside one fenced code block: one level lower (warning), "Conflict markers in a code block. If this is an example, ignore it." |
| `safety/secret` | safety | error | no | AWS (`AKIA`…), GitHub (`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`, `github_pat_`), Slack `xox?-`, Stripe `sk_live_`/`rk_live_`, Google `AIza`, npm `npm_`, JWT (`eyJ` header that decodes to JSON with `alg`/`typ`), private key blocks with key material; exact lengths, placeholders (`XXXX…`) rejected; message masked (`ghp_…3fG5`); no "Ignore once" (its key would copy the secret and its surroundings into app data), only "Ignore rule on this page" and "Turn rule off" |
| `leftovers/todo` | leftovers | info | no | `TODO`, `FIXME`, `XXX` as words in prose and HTML comments; not a section heading that is just `TODO` (a README's checklist) or the word used as a noun ("a `TODO` checklist", "see `TODO`") |
| `leftovers/placeholder` | leftovers | warning | no | `Lorem ipsum`, `TBD`, `xxx`/`XXXX` placeholders, placeholder headings: `TODO`/`FIXME`/`TBD` in capitals alone or before a colon, or in any case before a colon (`TODO: write intro`, `TBD`, `Todo: Einleitung`; not `Todo app tutorial`, not a `TODO` section) |

Every rule: exact UTF-16 ranges into canonical text, findings only in the content the rule is about (prose rules see
`extractProse` output only), deterministic order and ids.

## Spelling

Words come from `@gitedit/spell`'s `tokenize` with the page dictionaries' WORDCHARS, so German abbreviations and
truncated compounds reach the dictionary whole (`usw.`, `z.B.`, `bzw.`, `Dr.`, `Haus-` in `Haus- und Gartenarbeit`,
`-laken`). A token is correct when the dictionaries (or the project words) accept it as written, without a trailing
dot or hyphen they do not know, with the following dot where `.` is no word character (`etc.`), as a capitalised
compound tail (`-laken`), without a clitic (`geht’s`, `gibt’s`, `so’n`, possessive `’s`), as an English prefix
before a hyphen (`pre-commit`, `re-run`), or when every part of a hyphenated word is (BREAK). A rejected hyphenated
compound reports only its wrong parts; the dot and hyphen are never part of a reported range.

Skipped as wholes (the tokenizer splits them): single letters, numbers, acronyms of 2-6 capitals (also `APIs`,
`CSP's`), camelCase, anything whose whitespace-delimited chunk has `/ \ @ # _ = $ < > { } | ^ ~ * % +` or `://`
(`foo_bar`, `user@example.com`, `src/app.ts`, `#123`, `@mention`, `%APPDATA%`, `Ctrl+K`), a colon between letters
(`dev:web`; not the German gender colon `Nutzer:innen`), dotted names (`node.js`, `example.com`), kebab-case with digits, file extensions (`.md`), language tags (`de-DE`), `--options`,
lower-case names of three or more hyphenated parts (`vite-plugin-pwa`) and units after a number (`20 µs`, `24 px`).

Words with a letter of a script none of the page's dictionaries is written in (the `Intl.Locale` likely script: Latin
for English and German, Cyrillic for Russian, …) are not checked: CJK clauses (no spaces, one "word" each), Hebrew,
Arabic, Cyrillic or Greek words on an English page, the language names of a README's language switcher. Letters of no
particular script (`µ`) do not count.

Swiss German (de-CH, also for de-LI pages) accepts `ss` where the dictionary has ß and suggests no ß (see the engine).

**Paragraphs in another language (F33, Q-46).** The user's Settings languages and the repository's `language` that a
page does not list are its alternate languages (`alternatePageLanguages`), looked up with `SpellingEngine.installed`
(installed dictionaries only, never reported missing; without `installed` there is no detection). When the page's
languages reject at least two words of a prose block, each alternate language is tried alone on all of the block's
words; if one accepts more of them than the page's languages do, the block is checked with the page's languages and
that one together (message `(German, English)`, `data.lang` `de-DE,en-US`, suggestions from both). A German paragraph
with a few English loanwords stays German, so the loanwords are still reported.

## Invariants

- Problem ranges satisfy `from < to` (page-level: `0, 0`) and `text.slice(from, to) === quote.exact` at run time.
- Fix edits lie inside the problem's range or within its quote context (at most 32 units before or after), so
  `planFix` can verify every character they touch; at most one fix per problem has `autofix: true`.
- Ids depend on rule, page, quoted text and occurrence index only: edits elsewhere on the page keep them.
- Messages contain no rule, requirement or decision ids; secrets never appear in messages, and secret problems offer
  no "Ignore once" (whose key stores the quote).
- Nothing here executes repository content: `checks.json` is parsed by an own JSON(C) parser, YAML by the reader of
  `@gitedit/markdown` (`parseYamlDocuments`: the `yaml` library with its check for a key written twice made in one
  walk, R3-14; a YAML example of 30,000 keys took 9 s on every check of its page), globs by the matcher of
  `@gitedit/platform` (`compileGlobs`; POSIX paths everywhere).
- A glob of `checks.json` cannot hold the checks up (review R3-8, and P2 and P8 of the review of its fixes): no
  regular expression is made of it, and one path costs at most the length of the glob times the length of the path.
  picomatch is only imported by `test/glob-picomatch.test.ts`, which holds the matcher against it.
- Nor can the number of entries (P3): the lists and the patterns of a file have limits (the `MAX_…` constants above),
  a config's globs are compiled once, and the spellings of `terminology` are found in one walk over the text
  (`findTerms` in `rules/spelling.ts`: the spellings sorted once per config, narrowed down character by character at
  each place one may begin), not with a regular expression for each.

## Layering

Depends on `@gitedit/markdown` (parse, source maps, front matter, raw-syntax ranges), `@gitedit/workspace` (link
resolver `resolveHref`, `brokenLinkFix`, `rewriteDestText`, `anchorMatches`), `@gitedit/text` (edits, offsets),
`@gitedit/platform` (errors, paths), `@gitedit/spell` (the tokenizer, catalogue fallbacks and speller sets of the
engine); the `./harper` entry also on `harper.js` (Apache-2.0, WebAssembly; only the checks
worker imports it, on first use). Rules use only the `SpellingEngine` and `GrammarResults` interfaces, so tests and the
mock can pass any implementation. DOM-free, Node-free; runs in the checks worker and in-thread in the mock services
(without Harper: the mock has a small stand-in).

## Requirements

FR-CHECK-02, FR-CHECK-03, FR-CHECK-08..19 (rules, config, anchoring, autofix), FR-CHECK-21 (`commit.block`), FR-CHECK-22
(grammar), FR-CHECK-23 (`LIVE_RULES`), FR-LINK-03, FR-LINK-04, FR-AI-05, NFR-08. Decisions D-33, D-56, D-57. IMPLEMENTATION 3.8 (link index), 3.13 (Checks and spelling).

## Performance

`test/perf-bench.test.ts` (Windows laptop, medians of 5 runs, generated pages with every rule on, a fake spelling engine
and a 2,000-file repository): 8 KB about 15-25 ms, 80 KB about 90-120 ms (244 / 2,356 problems). `parse()` is
most of it; the rules alone take about 25 ms for 80 KB (spelling 13 ms, links 3 ms, everything else 1-3 ms each).
Pass `PageInput.doc` to reuse a parse. Quick suggestions are computed for at most 100 distinct words per page (more
on demand in the app).

Checks while typing (`LIVE_RULES`, the real en-US dictionary, the start of `docs/specs/IMPLEMENTATION.md` as the
page, a cloud container): the first check of a page fills the engine's caches (about 250 ms for 8 KB); after that each
check with one changed word takes about 20 ms for 8 KB and 170 ms for 80 KB, about as long as parsing the page: the
other rules add little, so leaving them out saves little, and checking only the current paragraph would save the
parse at the cost of getting its context right. It runs in the checks worker, off the typing path.

Grammar is Harper's time: about 25 to 55 ms per 1,000 characters of prose after a warm-up (a cloud container; the
repository's 500,000 characters of documentation in about 40 s), plus about a second to build a linter.

## TODO

- [x] Problem model, rule catalogue, all 36 rules (IMPLEMENTATION 3.13)
- [x] `checks.json` bounded: globs by `@gitedit/platform`'s matcher, limits on the lists and on the patterns,
      a config's globs compiled once, terminology found in one walk (review round 3)
- [x] Grammar with Harper (FR-CHECK-22, D-56): grammar texts, mapping, four rules, the Harper entry; rules reviewed
      over the repository's documentation (`HARPER_RULES_OFF`)
- [ ] Grammar: turn single Harper rules off in `checks.json`; teach Harper the project and personal words
- [x] Prose extraction with exact maps; words from the spell package's tokenizer
- [x] `createSpellingEngine` (catalogue fallbacks, speller sets, runtime words, caches); real-dictionary tests
- [x] False-positive review over the repository's own documentation (README, CONTRIBUTING, `docs/`, package READMEs)
- [x] `checks.json` parsing, severities, byte-minimal writers; project dictionary
- [x] Anchoring (`reanchor`), `planFix`, `planAutofix`; property tests
- [x] Fixture repository: exactly the manifest's broken links, conflicts in the `merging` state
- [x] `ExternalLinkResult.notChecked` (`private-address`, `ignored-domain`, sent by the desktop host when it refuses a
      destination): such links are not reported, since they were not checked and are not broken
- [x] Conflict markers in the page's `conflict-marker-size` when known (`PageInput.markerSize`, `scanConflicts(text, markerLength)`)
- [x] `scanConflicts(..., { conflicted: true })`: in a file git reports as conflicted, a middle or base marker line left
      without its opening marker counts as git's (Read, the preview and Edit show it as a leftover marker line; FR-GIT-03)
- [x] Checks while typing (FR-CHECK-23, D-57): `LIVE_RULES` and `CheckContext.rules`; benchmark
- [ ] Per-paragraph language detection (`ProseBlock.lang` is reserved)
- [ ] Read words from existing `cspell` / `.vale.ini` / markdownlint configs (plan, later)

## Tests

`pnpm --filter @gitedit/checks test` or `pnpm vitest run --project checks` (`--silent=false` prints the benchmark;
`GITEDIT_BENCH_STRICT=1` tightens its bounds). `test/fixture.test.ts` builds `tools/fixture-repo` twice (about 2 s).
`test/harper.test.ts` loads the real Harper binary from `harper.js` (about a second).
`test/real-dictionaries.test.ts` reads en-US, en-GB, de-DE and de-CH from `packages/spell/vendor/` (`pnpm install`
fetches them; offline it fails naming `pnpm --filter @gitedit/spell run fetch`).
