# D-57: Checks while typing for the cheap rules, behind a setting

Status: Accepted · Date: 2026-12-08 · Refines: D-33 (checks run on request only), Q-48

## Context

Checks run only when the user asks for them (D-33, FR-CHECK-01), so a misspelling shows only after "Run checks" or
"Check this page". Writers know immediate underlines from word processors. Q-48 asked whether the cheap rules
(spelling of the text being written, conflict markers) should run while typing, and answered "later, behind a
setting", once the cost was measured. NFR-03 (typing stays smooth) holds with 500 underlines; what was unknown was the
cost of checking the page again and again.

## Decision

- **A setting, off by default.** Settings › Spelling "Check while typing" (`UserSettings.checksWhileTyping`). It is
  a user setting on this computer, like "Check spelling", not a repository setting.
- **The page open in the editor, nothing else.** When a page opens in Edit or Source, and about 600 ms after each
  pause in typing (`checksTiming.liveDelayMs`), the ChecksService asks the checks worker to check the page's text
  (`checkText` with `live`). Pages without an editor are not checked.
- **Only the cheap rules that read the page alone** (`LIVE_RULES` of `@gitedit/checks`): misspelled and repeated
  words, the glossary, missing dictionaries, conflict markers and possible secrets. `CheckContext.rules` turns every
  other rule off, so the result is exactly the full check's problems of those rules, ids included. Links (they need
  the file list and other pages' headings), structure, accessibility, leftovers and grammar (Harper takes far longer)
  still wait for a run.
- **The whole page, not the current paragraph.** Measured (`packages/checks/test/perf-bench.test.ts`, the real en-US
  dictionary, a cloud container about twice as slow as the maintainer's laptop): a live check costs about as much as
  parsing the page, about 20 ms for 8 KB and 170 ms for 80 KB, and that runs in the worker, off the typing path.
  Checking one paragraph would need a partial parse whose context (code fences, lists, front matter) is hard to get
  right, for little gain. At most one live check per page runs at a time; changes meanwhile start the next one.
- **Only the live rules' problems are replaced.** The page's other problems from a run stay and follow the edits as
  before (FR-CHECK-03). A page no run checked is "live-only": its problems are listed in the Problems panel and
  underlined, but it is never "may be out of date", "Run again" does not cover it, and the status bar keeps saying
  "Run checks" until a run. Closing its editor, deleting the page or turning the setting off removes a live-only
  page's problems; "Clear all" empties the list until the next change.
- **Dismissed stays dismissed.** A live result skips problems ignored meanwhile ("Ignore once", ignored rules and
  words start the open pages' live checks again), and a run that ends while the user kept typing checks the page
  again at once, so the newest text keeps its underlines.
- **The browser's spellchecker stays off** while the setting is on, so words are never underlined twice.

## Consequences

- Typing a misspelling, a conflict marker or a key shows its underline a moment later, with the usual card and fixes.
- The checks worker parses the open page once per pause; with very large pages and fast typists it is busy more often,
  but never blocks the editor, and a run still goes first in the worker's queue order.
- Settings, the editor and the Problems panel need no new states: live problems are ordinary problems.
