# D-56: Grammar and style checks with Harper, English only, off by default

Status: Accepted · Date: 2026-12-08 · Refines: D-33 (Checks), answers Q-47

## Context

Checks (D-33) find broken links, misspellings, structure and safety problems, but not grammar. Many people who write
documentation in English are not native speakers, and mistakes such as "a error", "they has" or "their" for
"they're" pass every check today. Q-47 asked whether a grammar layer should use Harper (offline, WebAssembly, English
only) or LanguageTool (many languages, but a server), and proposed Harper for English first, off by default.

Measured with Harper 3.2.0 (`harper.js`, Apache-2.0, by Automattic) in Node:

- The binary is about 20 MB (8 MB compressed); building a linter takes about a second, linting about 25 to 55 ms per
  1,000 characters (a typical page in a fraction of a second, this repository's 500,000 characters of documentation
  in about 40 s on a cloud container).
- With Harper's defaults, this repository's documentation gave about 900 findings, almost all of them wrong for
  technical writing: `ms` should be "milliseconds", `config` "configuration", `Ctrl` "Control", a comma before every
  last "and" (Oxford comma), `file name` "filename", words Harper does not know split apart (`commit's` → `comm it's`).
  With the rules below turned off, 27 findings were left.
- Harper's `isLikelyEnglish` tells German from English sentences reliably enough to skip German paragraphs.

## Decision

- **Harper, bundled, run in the checks worker.** `@gitedit/checks/harper` (its own entry, so only the worker loads
  it) wraps `harper.js`; the worker imports it on first use, so its bundle stays small, and the binary is a static
  asset of the desktop build (about 20 MB in the installer). Nothing is downloaded, and no text leaves the computer.
  LanguageTool is not used.
- **Off by default, a user setting.** Settings › Spelling "Check grammar and style" (`UserSettings.grammar.enabled`).
  When it is on, every run and "Check this page" also check grammar; the summary before a commit (D-55) does not (it
  names what breaks, and grammar is slow), so `grammar` in `checks.json` `commit.block` has no effect.
- **English pages only.** A page whose languages (front matter, `checks.json` `language`, the Settings languages)
  include English is checked in the dialect of its first English tag (`en-GB`, `en-AU`, `en-CA`, `en-IN`, otherwise
  American). When the page also lists other languages (for example the Settings languages `en-US, de-DE`), a paragraph
  is checked only when Harper thinks it is English.
- **Four rules in a new category, Grammar.** `grammar/grammar` (warning), `grammar/word-choice` (warning),
  `grammar/punctuation` (info) and `grammar/style` (info), chosen by the kind of Harper's finding. Like every rule they
  can be set or turned off in `checks.json`, in front matter (`checks: { grammar: false }`) and in
  `<!-- gitedit-ignore grammar -->` regions, and their problems can be ignored once. Harper's findings about spelling
  are dropped: the app's own spelling engine checks words.
- **Prose as the spelling rules see it.** Harper gets plain text, one prose block at a time (paragraph, heading,
  table cell, front matter value; not image alt text), from the same Markdown-aware extraction as spelling: emphasis
  joins, a soft or hard line break becomes a space (also `<br>`), a footnote reference disappears, inline code, math,
  HTML and images become a placeholder word that never touches a word next to it, and
  a finding that touches a placeholder (or only spaces away from one, as in "a `npm` command") is dropped. Findings
  map back to the source; a suggestion becomes a fix only where the source is written exactly like the text.
- **Asynchronous checker, synchronous rules.** `checkPage` stays synchronous: the worker lists a page's texts with
  `grammarInputsOf`, lints them, and passes the results as `CheckContext.grammar`, as it does for external links.
  The checker keeps the results of about 4 million characters of text, so a second run lints only what changed.
- **Harper's rules that are off** (`HARPER_RULES_OFF` in `packages/checks/src/harper.ts`): its spell checker and the
  rules about word spelling the app does itself, fragments (sentence capitals, title case), spaces, and the opinions
  listed above. Suggestions are never autofixes.

## Consequences

- Non-native writers get grammar help on request, offline, without an account. The installer grows by about 8 MB.
- The first check after starting the app waits about a second (two on a slower computer) for Harper; whole-repository
  runs take noticeably longer with grammar on (roughly a minute per 1,000 pages of typical length), so grammar stays
  off by default.
- Harper is less precise on technical text than on general prose; the remaining findings are reviewed as Harper
  changes. Turning a single Harper rule off from the app or `checks.json` is not possible yet: only the four
  `grammar/*` rules can be.
- A new Harper version is a dependency update of `@gitedit/checks` (the attribution in Help names its version); its
  tests run the real binary in Node.
- German and other languages get no grammar checks. LanguageTool would need a server and the network opt-in; it is
  not planned.
