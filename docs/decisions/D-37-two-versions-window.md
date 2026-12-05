# D-37: Edits that meet a change on disk are combined word by word; where both changed the same words, the Two versions window asks

Status: Accepted · Date: 2026-10-18 · Refines: FR-REPO-09, FR-EDIT-15 · Supersedes: the overlap rule of D-36 ("the version
on disk wins, as one undoable change")

## Context

D-36 writes every edit about half a second after it is made. A change that another program (an AI agent, another editor, a
`git` command) makes to an open page inside that half second meets edits not written yet. D-36 combined both with a
line-based 3-way merge and, when the merge failed, let the version on disk replace the user's last edits as one undoable
change with a notice ("Undo brings them back").

Testing the desktop app with a program writing the open page showed two problems:

- The line merge counted changes on neighbouring lines as one conflict (git's rule: changes that touch conflict). Typing at
  the end of step 3 while an agent changed step 2 threw the typing away. Markdown paragraphs are one line each, so two
  edits in one paragraph always conflicted too.
- When the edits really overlapped, the user's text silently left the editor. The notice offered Undo, which writes the
  user's version back over the other program's change. There was no way to keep both, or to see what the other program
  had changed.

The product owner asked for automatic merging where possible, a choice in "the merge window" for complicated cases, a
follow-up window when the file changes again while the user decides, and copy that makes clear the window is about the two
versions of the file, not a git merge.

## Decision

**Combining.** `takeDiskText` (one function for the workspace worker's `diskChange` and the session's main-thread fallback)
calls `@gitedit/diff` `mergeTexts(base, ours, theirs)`. It runs git's line merge (the xdiff port the Merge screen uses).
Each conflict is then merged again over its words (`segmentWords`; whitespace runs are tokens of their own, so words next
to each other never touch). Only lines with a word conflict stay a conflict. Everything else is combined, also on those
lines and on both sides of them, so neither choice drops a change the other side made elsewhere. Insertions at the same
place, and changes that overlap or touch, stay conflicts. Git merges keep git's regions (`refine` is not set there,
FR-GIT-11).

**Asking.** When words still conflict, `buildMergeDocument({ refine: 'words', granularity: 'blocks' })` returns the places
to decide. The session (`RealPageSession`, and the mock) then works as follows:

- It keeps the user's text in the editor. Nothing jumps and nothing is lost.
- It takes the file's blob as its disk state, so the next write is checked against it.
- It writes nothing until the user has chosen. `flush` rejects with `CONFLICT`, `flushAll` skips the page, and the close
  guard asks before the window closes, because the text is `pending`.
- It refuses AI edits, fixes and restores meanwhile, because the user's choice would drop them.

`EditSessionState.conflict` (`DiskConflictView`) holds `doc`, `round` and `changedAgain`.

**GitEdit's own edits.** Link rewrites, restores and Checks fixes that GitEdit writes into an open page
(`applyStructuralEdits`) can meet edits not written yet too, for example when a move is applied while the user types. They
are combined the same way, and where they changed the same words the same window asks. Nothing is marked "Changed outside
GitEdit.md", since GitEdit made the change. Before, a line merge let the rewrite replace the typing.

**The Two versions window** (`screens/page/DiskConflictDialog.tsx`, design board TwoVersions). The page screen shows it
whenever its session has a conflict, in every mode. It is a window-sized modal that cannot be dismissed. Focus goes to the
window, not to a choice, so keys typed on change nothing. Inside are the Merge screen's panes (`ConflictView`) in the
window's own words (`diskWords`):

- the panes are "Yours" ("Your edits, not saved yet") and "On disk" ("Changed by another program");
- the ticks are "Use yours" and "Use disk version", and both together keep both, yours first;
- Edit lets the user write their own text;
- the places are called "Overlap 1 of 2" instead of conflicts, and there are no branch names;
- the header says "This only decides what the file holds: no branch or commit is involved."

"Save result" becomes active once every overlap is decided. It hands the resolutions to
`PageEditSession.resolveConflict`. The session applies the result as one undoable change, so Undo brings the user's own
version back. It marks what came from the file "Changed outside GitEdit.md"; text the user wrote in the window is theirs.
It then writes at once.

**While the user chooses.** Changes on disk are not taken. The window notes them in its footer ("The file changed on disk
again meanwhile …"). After the choice the session takes the newer file against the version the user chose. Where that
combines, it is written. Where it meets the chosen text at the same words, the window opens again as a follow-up
(`round` 2: "This page changed on disk again", "Yours: The version you chose", "On disk: Changed again meanwhile"). A file
deleted meanwhile shows "This page was deleted on disk" with "Put it back" after the choice. The choice is kept.

**Leaving the page.** A page closed with a choice still open keeps its session, its text and the conflict. Opening the
page again shows the window again (`revive`). A notification says the last edits are not saved until the user chooses,
with **Open page** (a new `open-page` notification action). Closing the repository drops the choice, with an error
notification.

## Consequences

- No silent loss: the user's typing is either combined or shown in the window until they choose. The old notice
  "Changed outside GitEdit.md while you were typing … Undo brings them back" and `EditSessionState.overwritten` are gone.
- More is combined than before (neighbouring lines, different words of a paragraph). Two independent edits can be
  combined into a sentence that neither side wrote as a whole. The parts the other program brought are marked, so the
  user sees them before committing.
- `ConflictView` and the merge model take a vocabulary (`ConflictWords`: `mergeWords` for the Merge screen, `diskWords`
  for the window), so the two screens share their layout and behaviour but not their words.
- `@gitedit/diff` exports `mergeTexts` and the `refine: 'words'` option. The workspace worker now loads `@gitedit/diff`
  for `takeDiskText`.
- Limits: the window belongs to the page on screen; another page with a choice still open asks when it is opened
  again (the notification's **Open page**). Typing that reaches the session while the window is open (a race; the window covers the editor) is combined with the
  choice where it can be, and otherwise gives way to it. Link rewrites, restores and fixes that arrive meanwhile are
  taken after the choice like a newer change on disk, without marks.
