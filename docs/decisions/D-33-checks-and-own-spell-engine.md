# D-33: Checks, run on request, with our own Hunspell-compatible spell engine

Status: Accepted · Date: 2026-10-11 · Refines: FR-EDIT-17 and IMPLEMENTATION 3.4 (spelling), 3.8 (linting), FR-LINK-03/04

## Context

Documentation goes stale quietly: links break when pages move, words get misspelled, headings drift. FR-LINK-03
asks for a broken-link checker with page warnings and a repo report, FR-LINK-04 for an optional external link check,
FR-AI-05 and FR-LINT-01 for structure checks. FR-EDIT-17 and IMPLEMENTATION 3.4 planned spelling through Electron's
and the browser's spellcheckers. Those only check what is on screen, differ per OS, cannot skip code or URLs
reliably, give no problem list and no whole-repo run, and know no project dictionary in git; Electron also
downloads its dictionaries from a Google CDN (NFR-08). The user decided:

- spelling must work in many languages, with English and German first-class, and German compounds must work very
  well;
- no third-party spell engine: our own, Hunspell-compatible, so the free Hunspell dictionaries work;
- English (US) is built in; other languages are downloaded on demand from a pinned list;
- checks run only on request; network use is off by default and can be turned on per repository;
- no MCP server or AI findings; a grammar layer comes later.

The available JavaScript Hunspell ports are slow or incomplete on compound-heavy languages, and a WASM build of
Hunspell would be a compiled third-party dependency with its own licence and update cadence. The dictionary research (30 pinned
wooorm/dictionaries packages, 215 golden verdicts) showed what the engine needs: without compound flags carried by
affixes, 22 of 60 correct German words fail, and without FORBIDDENWORD, 159 of 167 forbidden German roots pass.

## Decision

- **One feature, "Checks" (FR-CHECK-01 to FR-CHECK-20).** Rules with stable ids in six categories (links,
  spelling, structure, accessibility, leftovers, safety) and three severities (error, warning, info) produce
  problems of one shape: range plus text quote, message, fixes and actions. The Problems panel is the repo report of
  FR-LINK-03; the structure rules stand in for markdownlint (FR-LINT-01) for now.
- **`@gitedit/spell`: our own Hunspell 1.7-compatible engine**, DOM-free and Node-free, depending only on
  `@gitedit/platform`. Lookup-time affix stripping (never pre-expansion), Hunspell compounding, casing, BREAK,
  ICONV/OCONV and suggestions, plus the pinned dictionary catalogue (`@gitedit/spell/catalogue`). No third-party
  spell library.
- **`@gitedit/checks`: the rules package**, DOM-free and Node-free: problem model, Markdown-aware prose extraction,
  rules, `checks.json` and word-list parsing and editing, anchoring and autofix planning. It imports `@gitedit/spell`
  for the tokenizer, the catalogue's language fallbacks and `createSpellingEngine` (speller sets, runtime words,
  caches), but the rules only see a `SpellingEngine` interface, so its tests and the mock services run the real rules
  with a small engine.
- **A third worker, the checks worker**, with its own host port, runs the rules and the spell engine. The main
  thread's `ChecksService` keeps the problem list, re-anchors it and applies fixes. The host does every network call
  of the feature (dictionary downloads, external links); the renderer and the workers make no network request for
  Checks.
- **Dictionaries.** English (US) (`dictionary-en`, MIT AND BSD) is fetched at build time, checked against its
  SHA-256 and bundled, like the draw.io webapp (D-27). Every other language is downloaded once, on demand, by the
  host, only from the catalogue's pinned jsDelivr URL and verified against size and SHA-256, into
  `<userData>/dictionaries/<lang>/`, and verified again on every read. The German dictionaries are
  `GPL-2.0 OR GPL-3.0`, so they are downloaded, not bundled (Q-44).
- **On request only.** "Run checks" in the status bar (This page, All pages), "Check this page" in the page menu,
  and the panel's "Run checks" (also Pages changed on this branch). Nothing runs while typing, on save or before a
  commit. After edits the problems follow the text and the status bar says the results may be out of date.
- **Network is opt-in per repository and local.** "Check links to other websites" is stored in app data per
  repository, never in the repository, so a clone cannot turn it on.
- **Autofix applies only safe fixes.** At most one fix per problem is marked safe (link case, permanent redirect,
  a repeated word that is never correct twice, such as `the the` or `und und`, terminology, bare URL, trailing
  whitespace, and in spelling only a lone word whose one dictionary spelling differs by case and has mixed case, such
  as `github` → `GitHub`). "Autofix {count}" applies the safe fix of every problem visible after the panel's
  filters, verifies each quote first (the text and its neighbours up to the nearest whitespace, so typing right next
  to a problem makes it outdated), skips stale or overlapping fixes, and is undoable (one step per open page, one
  `WorkspaceEdit` for closed pages).
- **Config in its own file, `.gitedit/checks.json`**, next to `.gitedit/dictionary.txt`, rather than a section of
  `config.yml`: the app edits it from problem actions ("Ignore rule on this page" adds an `overrides` entry for the
  page, "Turn rule off for the repo" sets the rule to `off`, plus a last `overrides` entry for all files when an
  override would turn it on again), and it has the shape of the tool configs teams already know
  (`.markdownlint.json`, `cspell.json`). It is data only, validated without eval. Page front matter (`lang`,
  `checks`) and `<!-- gitedit-ignore -->` regions (every rule, or only the categories and rules they name, such as
  `spelling`) override it per page.
- **Native spellcheck off per page.** Chromium's spellchecker is turned off for a page once our results exist for
  it, and while "Check spelling" is off, so words are never underlined twice. Its downloads stay blocked.

## Consequences

- Spelling works the same on every OS and in whole-repo runs, offline after a language is installed, and the project
  dictionary travels with the repository.
- We own a spell engine, including its suggestions. Correctness rests on the tests: the 215 golden verdicts, an
  "unmunch" consistency property, mutation bounds and a mini fixture per directive and suggestion phase, on real
  dictionaries fetched into the git-ignored `packages/spell/vendor/` (by `pnpm install`, the desktop build or the
  tests; offline, a missing dictionary fails the tests with the fetch command, they never skip). Suggestion quality
  is held by a corpus of 493 realistic misspellings (top-1 95 % in English and German today). Where we deviate from
  Hunspell, it is written down in the spell package's README.
- The performance targets of IMPLEMENTATION 3.13 hold on real dictionaries (de-DE loads in under 40 ms, a German
  compound checks in a median of about 50 µs), and NFR-03 holds with 500 problems on a page (frame work p95 under
  8 ms in the editor's Playwright suite). A whole run over about 1,000 real pages is not measured yet.
- The dictionaries are old (SCOWL 2020, igerman98 2016), so current technical words need the project and personal
  dictionaries. The English dictionaries are ASCII-only, so they accept accented loanwords whose plain form they know
  (`café`, `naïve`); no other language folds accents. The wooorm de-CH list keeps ß, so the checks engine has a Swiss
  mode for de-CH and de-LI pages that also accepts ss wherever ß is correct and suggests ss (Q-45).
- A new dictionary version means a new catalogue entry with new hashes; the URLs never float.
- The host now makes HTTP requests of its own (dictionary downloads, the link checker). They police themselves
  (pinned URLs and hashes; for links http(s) only, rate limits per host, no credentials, manual redirects over
  Electron's `net.request`, validated arguments, and public internet addresses only: the link and every redirect
  target are checked before the request, so a repository cannot make the host reach this computer, the local network
  or a cloud metadata service), because host requests do not pass the renderer's network filter. DNS rebinding is
  not caught. HostApi grew to v3 for them; MainApi v5 adds opening the two checks files from Settings.
- Two repository files (`.gitedit/checks.json`, `.gitedit/dictionary.txt`) are written by the app, always as visible,
  undoable edits that show up in Changes and only when the user asks; app state (ignored problems, the personal
  dictionary, the network opt-in, the link cache) stays in app data. "Ignore once" keys keep only hashes of the quoted
  text, and secret problems cannot be ignored once, so no page text, and no secret, is copied into app data.
- Until a page has been checked, Chromium's own spellchecker may still mark it where the platform provides a
  dictionary without a download.
- Grammar (Harper, LanguageTool), live checks while typing and a summary before committing are left for later
  (Q-47 to Q-49). On web, external links need the backend proxy because of CORS.
- IMPLEMENTATION 2.3, 2.4, 3.1, 3.4, 3.8, 3.11, 3.12, 5.1, 5.2 and the new 3.13 describe the result.
