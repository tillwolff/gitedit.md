# D-38: An open diagram's changes and a change on disk are combined shape by shape; where both changed the same shapes, the Two versions window asks

Status: Accepted · Date: 2026-10-19 · Refines: FR-REPO-09, FR-DIO-01 · Supersedes: the diagram part of D-36's change-on-disk
rule ("changes not written yet give way to it, and **Put them back** restores them")

## Context

D-37 combines a page's edits not written yet with a change made on disk, and asks in a window where both changed the same
words. The diagram editor still followed D-36. When another program wrote the open diagram while the editor held changes not
written yet (1 s after draw.io's last change, longer on a slow disk), those changes gave way to the file. The note offered
**Put them back**, which wrote the user's version over the other program's change. Neither outcome kept both, and the other
program's change was lost silently once the user pressed the button. A closed editor's last write that met a newer file kept
the user's version for this run with "Open again", which wrote it over the newer file in the same way.

The product owner asked for the same behaviour as pages: combine automatically where possible, ask in a clear window where
not, ask again when the file changes once more meanwhile, and never look like a git merge.

## Decision

**Combining.** `@gitedit/drawio` `mergeDiagrams(base, mine, theirs)` is a DOM-free three-way merge of draw.io files. Pages
are matched by id, cells by id, and both are merged as follows:

- a side that changed nothing takes the other side, deletions included;
- when both changed a cell, its attributes are merged one by one, with draw.io's defaults counting as absent as in the
  canonical form;
- the keys of `style` are merged one by one (`fillColor` here, `fontColor` there);
- child elements are merged one by one when both sides have the same names in the same order (the geometry, the points of
  an edge).

So one shape moved here and renamed there, or two different shapes changed, combine on their own. Cells and pages that one
side added stay after the item they follow on that side. If the merge drops a cell's parent (one side deleted a layer or
group the other drew into), the cell moves to the first layer. A connector whose end is gone keeps its route without it.
Both stay openable. Compressed pages and bare `mxGraphModel` files are read, and the result is an uncompressed `mxfile`. A
version that cannot be read as a diagram is one choice of the whole.

**Conflicts.** These count as conflicts:

- a cell both changed at the same attribute or style key (`shape` or `connector`, with its label, or a connector's ends
  "Build → Staging");
- a cell one side deleted while the other changed it;
- a page's settings (name, grid, background, size) both changed differently;
- a whole page one side deleted while the other changed it.

**The editor** (`overlays/DiagramEditor.tsx`). On a change on disk, or on a write that meets one (`CONFLICT`), the editor
compares draw.io's last change with the version it last loaded or wrote (`baseXml`). draw.io reports a change a moment after
it is made, so the editor first asks draw.io what it shows: an edit made just before the other program wrote is the user's
too. `diagrams.flushWrites` (closing the window, quitting, git operations) asks the same way, so an edit made right before
the window closes is written instead of lost.

- **Nothing pending.** The file is taken as before, with the note "Reloaded: changed outside GitEdit.md".
- **Pending, no conflicts.** The result is shown in draw.io through its `merge` (which keeps the open page) and written, with
  the note "Combined with a change made outside GitEdit.md".
- **Pending, with conflicts.** draw.io keeps the user's version and nothing is written. `diagrams.flushWrites` rejects, so
  closing the window or quitting asks first and git operations report it. Escape and Ctrl/Cmd+W do not close the editor.
  The Two versions window opens over it.

**The window** (`overlays/DiagramConflictDialog.tsx`, design board TwoVersionsDiagram) uses the page window's frame and the
Merge screen's panes in the same words (`diskWords`). Its title is "This diagram changed on disk while you were drawing".

- The panes are "Yours" and "On disk", each with a picture of the current overlap's page. The pictures show every overlap
  resolved as that side, drawn by the hidden render instance.
- Each overlap is ticked "Use yours" or "Use disk version". A shape cannot be both, so the choice is one of the two.
- The Result shows the list of overlaps and the result's picture.
- The header says "This only decides what the file holds: no branch or commit is involved."
- "Save result" shows the result in draw.io and writes it.

A change on disk while the window is open is noted in its footer and taken after the choice. Where it combines, it is
written. Where it meets the chosen shapes, the window opens again: "This diagram changed on disk again", with "The version
you chose" against "Changed again meanwhile". A file deleted meanwhile shows "Deleted outside GitEdit.md" with "Put it
back" after the choice.

**A closed editor.** What draw.io showed when the editor went is never written over a newer file. This covers a reload that
came after it, an open window, and a final write that met a newer version. The user's version is kept for this run with the
version it was made from (`UnsavedDiagram.base`). The notification "<file> is not saved." offers "Open again", which loads
it and combines it with the file, or asks. `diagrams.flushWrites` does not retry such a kept diagram, and git operations and
quitting go on.

**Put them back** and the note "Your last changes were replaced." are gone.

## Consequences

- No silent loss on either side: the user's changes and the other program's are combined, or both shown until the user
  chooses. The other program's change is no longer written over by a single button.
- Edits combine more often than people expect, for example a shape moved while another program renamed it. The
  combination is shown in draw.io at once with the note, and the result is reviewed in Changes before committing.
- `ConflictView`'s vocabulary (`ConflictWords`, D-37) is reused for the diagram window, so pages and diagrams use the
  same words ("Overlap 1 of 2", "Use yours", "Use disk version").
- Limits:
  - z-order changes made on both sides keep the user's order;
  - two shapes added with the same id on both sides (rare: draw.io makes random ids) are a conflict;
  - AI edits that arrive while the window is open are replaced by the user's choice;
  - the pictures show one page at a time, rendered in the light theme;
  - a conflict's own text inside a shape cannot be edited in the window; the user edits it in draw.io after choosing.
