# D-36: Every edit is written to disk; the commit is the review

Status: Accepted; the overlap rule superseded by D-37 (pages) and D-38 (diagrams) · Date: 2026-10-16 · Refines: FR-EDIT-15, FR-REPO-09, NFR-05, FR-AI-21, FR-AI-22, FR-AI-27, FR-AI-28,
FR-AI-38, FR-AI-41, Q-39 · Supersedes: the writing half of D-28 (recovery drafts, the "changed on disk" dialogs)

## Context

GitEdit.md had two layers of "keeping" an edit: Save (editor buffer → working tree) and Commit (working tree → history).
The product owner's report: "the save feature is actually confusing and creates more problems than it solves. The action
of saving changes is already solved with the git commit feature." What the Save layer cost:

- Users had to learn a second, invisible state on top of git: unsaved dots (black or purple), "Unsaved" rows in Changes
  next to the git groups, "Save all", an autosave setting (off by default), recovery drafts, a "Recover unsaved changes"
  dialog, and "Keep mine / Take disk version" dialogs for pages and diagrams.
- Other programs saw a different file than the user. An AI agent working in the same repository with its own file tools
  (Claude Code, Cursor) read stale text, and its writes collided with the user's unsaved buffer: the user got the "This
  page changed on disk" dialog, or the agent's change was overwritten by the next Save. FR-AI-38 asked agents to use the
  MCP tools instead, but nothing made them.
- Every git action had to account for unsaved buffers (switch, merge, "set aside" counts, `saveAll` before a merge).

The Changes screen already shows every uncommitted change with its diff, and committing is where the user decides what
to keep. That is the review the Save layer duplicated.

## Decision

**Pages are written as they are edited.** The edit session writes its text to the working tree 500 ms after the last
change, and at the latest 2 s after the first change not yet written, so a long typing run is not held back. It writes at
once when the page's editor closes, before every git operation GitEdit runs (switch, merge, pull, commit, discard,
stash), when a window closes or the app quits (main's `before-close` round trip, which wrote drafts before), and before
"Restart to update". One write runs at a time; what changed meanwhile is written next. A write goes through the codec as
Save did (atomic, original EOL/BOM/encoding, untouched bytes unchanged: FR-EDIT-02, FR-EDIT-16), registers its echo with
the watcher, and writes nothing when the text equals the file. Every edit counts the same: typing, paste, undo and redo,
fixes, Format page, AI edits.

**There is no Save.** No Save button, no unsaved state (`dirty`, `hasDraft`, `lastEditBy`), no unsaved dots in the page
header, tree, status bar or Changes, no "Unsaved" group, no "Save all", no autosave setting and no macOS "edited" dot.
Mod+S stays swallowed (and writes a pending change now); a user who presses it out of habit loses nothing. The status
bar's save item says "Saved to working tree"; when a write fails (`LOCKED`, `PERMISSION_DENIED`, disk full), or while
the page is deleted on disk, it says "Not saved" in the danger colour and the page shows "Not saved." with the reason
and Try again. The text stays in the editor and the next change tries again; the error goes once the text is the
file's again. Closing a window, quitting or "Restart to update" ask only in that case: the renderer answers the close
guard that some changes could not be written, and main shows "Some changes could not be saved" with Cancel (the
default: the window stays open) and "Close without saving" (`apps/desktop/src/main/close-guard.ts`). A second quit
while the question is open waits for its answer. `flush()` rejects when the text could not be written, so callers
(the AI tools, restores) never report a write that did not happen.

**Changes on disk while a page is open** (FR-REPO-09): the editor takes them at once, without asking and without an undo
step, and marks the changed blocks "Changed outside GitEdit.md". When the last edits had not been written yet:

- they don't overlap the change on disk: both are kept (the 3-way merge the structural edits already use) and written;
- they overlap: the version on disk wins, as one undoable change, and the page says "Changed outside GitEdit.md while you
  were typing. Your last edits overlapped and were replaced by the version on disk. Undo brings them back." (Undo
  writes them again.) *Superseded by D-37:* edits are combined word by word, and where both changed the same words the
  Two versions window asks which to keep; nothing is written meanwhile.

A file deleted on disk stops the writes and shows "This page was deleted on disk." with "Put it back" (writes the
editor's text as the file); its marks stay meanwhile, so "Put it back" restores them, and go when the page closes
without it. When the file comes back on its own, the editor takes it like any change on disk (merged with what was
typed meanwhile, as one undoable change). Changes GitEdit makes itself (its own writes, link rewrites, fixes, restores, and the git
operations it runs) reload without marks: git operations are bracketed by `ctx.ownOperation()` (which writes what is
pending first), and disk reactions that arrive inside the bracket, or within 600 ms after it, are GitEdit's.

**Change marks** (FR-AI-27, revised). A mark is a range of canonical text with a kind:

- `ai`: changed by the chat or an MCP client (purple bar; hover: "Changed by Claude Code · 10:51");
- `external`: changed outside GitEdit.md while the page was open in Edit or Source (a dashed bar in the git "modified"
  colour; hover: "Changed outside GitEdit.md · 10:51").

Marks belong to the file for the rest of the run, not to the editor: `ChangeMarks` (one per repository in the renderer)
keeps them with the text they refer to, so closing and reopening a page keeps them, and a file that changed while closed
maps them through the difference. They move with every change (also when a folder is moved or renamed), go away when
their text is replaced (Undo of the AI edit, the user retyping it), when the file has no uncommitted change any more
(committed in GitEdit.md or elsewhere, discarded, or typed back by hand; never while a write of the file is still
pending), and when the repository closes. A commit drops only the marks of what it committed. Pure deletions leave no
mark. They are not kept across restarts.
The bar and the hover text (not colour alone) tell the kinds apart; the hover card says "Marked until you commit."

**AI and MCP edits are written like the user's** (FR-AI-22). An open page takes an AI edit as one undoable change, as
before; a page that is not open is opened, changed and closed, which writes it (no more "held" sessions). The marks show
the next time the page opens. Agents that write files with their own tools now reach the open page as well; their
changes are marked "Changed outside GitEdit.md" instead of with the agent's name. The MCP server's instructions say so
(FR-AI-38). The open diagram's live edits (FR-AI-41) are written by the diagram editor like the user's.

**The MCP server, simplified.** With no unsaved state, the tool host no longer keeps sessions open for pages the agent
changed (`SessionKeeper` is gone): an edit opens the page, applies, writes and closes. The relay's MCP server lives in
`apps/desktop/src/mcp/server.ts`; `resources/list` merges the pages of every window that allowed the client, resource
`list_changed` notifications go out only when the list changed (debounced by the SDK), and the hub sends a window's
catalog to the relays only when it changed. The server instructions (`mcpInstructions`) ask agents to prefer the tools,
because their edits carry the agent's name and join the open page's undo history, and say that direct file writes
reach the open page too, marked as changed outside GitEdit.md.

**Diagrams** (Q-39, revised). The draw.io editor writes 1 s after draw.io's last `autosave` event, one write at a time,
from the XML of that event: the open editor is asked for nothing while the user draws. The image of a `.drawio.svg` or
`.drawio.png` is rendered from that XML in the hidden render instance, which is served from its own host
(`gitedit-drawio://render/<version>/`) so Electron gives it its own process; it draws the page at 100 %, byte for byte
what the editor's export gave (`packages/drawio/scripts/compare-write-images.mjs`). Its header has Close only; Mod+S
writes now; Close, Escape and Mod+W close at once: what draw.io shows is captured first, and the write finishes after the
overlay closed (still awaited by window close, quit and git operations). A write that fails after the editor closed
keeps the diagram in memory for the run and shows "<file> is not saved." with **Open again**. An editor opened on a
file while the previous editor's last write still runs waits for that write ("Starting the diagram editor…"); the
page's picture of a closed diagram renders once, after its last write. A new diagram (tree "New
diagram" or the slash menu) is created by its first write, and the slash menu's image is inserted into the page then;
closing an untouched new diagram creates nothing. A change on disk loads at once through draw.io's `merge` (it keeps
the view) with the note "Reloaded: changed outside GitEdit.md"; changes not written yet give way to it, and **Put them
back** restores them. *Superseded by D-38:* they are combined shape by shape, and where both changed the same shapes
the Two versions window asks. A diagram deleted on disk shows "Deleted outside GitEdit.md" with "Put it back". The concern from
the docToolchain plugin (writing on every autosave caused problems, IMPLEMENTATION 3.9) is met by the debounce, one
write at a time, and the normalizer, which writes only when the canonical XML changed and keeps untouched pages byte for
byte.

**Slow disks never hold up the editors.** The user's requirement: "the editors must always feel responsive without
delayed input", also on old hardware or while other programs write a lot. So:

- Nothing on the input path waits for the disk, a worker, the host or git. The session mirrors each change
  synchronously; writes run on a timer, one at a time, and a slow write only means the next one carries more.
- Typing next to change marks does not rebuild them (the editor maps them; rebuilds happen only when marks are added
  or removed or an edit touches one, at most once per frame), and an outside change re-projects only the blocks around
  each changed region. The 3-way merge and the diff of an outside change run in the workspace worker
  (`diskChange`); the session applies the answer only if nothing was written or taken meanwhile, carries it over
  typing far from the change, and asks again otherwise (the main thread merges only after three rounds of typing).
- `savePage` answers as soon as the file is written; the page's re-parse and the link, search and quick-open index
  follow once writes pause (3 s), coalesced per page. Content refreshes and the git status after writes are coalesced
  (one in flight, one pending; a page already shown as changed re-reads the status 2.5 s after a burst of writes).
- An own write's echo is suppressed from the write's completion, however long it took; only `NOT_FOUND` means deleted.
  The host re-checks the file right before the rename, so another program's write that lands during a slow fsync is
  kept (`CONFLICT`) instead of being overwritten.
- A write checks that the file still holds what the page last read or wrote. When the file still holds the page's own
  last write by its size, modification time (sub-second) and inode, the workspace takes the stat for it instead of
  reading and hashing the whole file again, but only on a volume known to be local (`FsCaps.localVolume`): NFS, SMB/CIFS
  and FUSE clients cache attributes for seconds and report no other machine's change, so there every write reads the
  file. Changes from outside, applied changes, branch switches and failed writes forget the remembered write. Known
  limits: only the repository root's volume is looked at, and Windows drive letters count as local also when a
  user-mode file system (rclone, Cryptomator) serves them.
- `flush()` writes the text as it is when called and does not chase later typing. Read shows the open session's text
  at once. Reopening a page while its last write runs gets the same session back. Image paste or drop and page
  creation do not wait for page writes; moves, renames and other edits that read pages do. The branch dialogs count
  pending writes without waiting for them.
- The status bar says "Saving…" when a write runs about 400 ms longer than the timing allows, and "Saved to working
  tree" again once nothing is pending; the diagram editor's header does the same. Its spinner stands still: "Saving…"
  shows while the user types or draws, and while anything animates the browser draws every frame and shows each
  keystroke a frame later.
- A pasted or dropped file (an image, or a link to any other file) goes where it was pasted. While it is written the
  editor keeps that place twice: in canonical offsets, per page document (shared by every editor on the page, holding
  no view, mapped through every canonical change while a file is written) and in the document of the WYSIWYG view that
  shows it (mapped through every transaction; dropped when a re-projection, an undo or an edit in Source replaces what
  is around it with more than nodes of the same shape, such as new block ids or a list that became loose, or inserts
  something at a caret, and after any file landed that this view did not land itself). A keystroke maps the view's
  places in O(places × steps); a place's offsets are taken from it again only when the keystroke changed the place or
  its textblock (the printer diffs a changed textblock as a whole: in a run of equal characters its edit can be
  elsewhere than the keystroke) or when the printer could have made its edit at the offsets instead (the printed
  edit's range widened over the equal characters it can slide across, e.g. a list item typed in front of an equal one
  is printed after it). Elsewhere the mapped offsets are exact, so typing outside the textblock of a pending file
  converts nothing, also inside a long list or table, and with no file being written nothing runs at all. While Edit
  is shown the file lands through the view as a paste; while Source is shown, or after the editor was closed with the
  page still open, the same paste is printed and applied to the canonical text as one edit at that place, so the
  user's selection there maps exactly (the printer's minimal splice can start elsewhere, e.g. after the `![` shared
  with an image that follows).
- Where the file goes then: a selection made meanwhile is never replaced (one the file lands next to keeps what it
  held), and neither is anything typed or landed inside a selection the file was pasted over, nor are selections
  pasted over that overlap (each file goes in front of its own). Selected table cells are replaced only when the user
  has exactly them selected as the file lands; else the file goes to the start of the top-left cell. A gap cursor gets
  the file in a new paragraph, an empty paragraph gets it in front of what was typed there, a caret whose text was
  deleted up to a table, code block, list or quote gets a new paragraph in front of that block, a place that became
  part of a code block takes it just after that block, and a caret in front of the front matter just after that (a
  selection there is replaced, as on a fast disk). Select all is a place of its own: the whole page is replaced as on a
  fast disk, wherever the user's selection is when the file lands and also in Source or after the editor was closed;
  anything inserted in the page meanwhile makes it the place in front of the first block, so nothing is replaced. Text
  deleted at a caret comes back on the
  same side of it when an undo (or a redo) puts it back. Files pasted at the same place (the same caret, selection or
  selected block) land in the order they were pasted, whichever is written first, also when one of them was undone
  and redone meanwhile, the editor was closed and opened again, or two editors show the page; a caret at the start of
  a selection is a place in front of it. Limits: without the view's place (Source shown, the editor closed, or a
  re-projection around it) a gap or selected block inside a list, quote or table lands after its top-level block; a
  reload of the whole text (the fallback when an outside change does not fit) is one edit, so a place inside the
  changed text goes to its start, as the user's caret does; an undo that puts back text deleted and retyped at a caret
  in one step, or text deleted inside a run of equal characters, can put the file one character off; and a write that
  never settles keeps its place and one
  listener on the page's document until that document is dropped (the closed editor only as long as the host holds
  the write).
- Closing a window or quitting waits while the window's writes progress ("Saving your changes…" after 5 s, with Cancel
  and Close anyway; after 60 s the "Some changes could not be saved" question); the host lets running writes finish
  before it exits. The host's libuv thread pool is 16, so slow fsyncs do not hold up reads.
- Tests: dev:web takes `?write-latency=<ms>` (the mock's writes take that long); an unpackaged desktop build takes
  `GITEDIT_TEST_FS_DELAY_MS`, which delays every host file write (`apps/desktop/README.md`).

**Recovery drafts are no longer written** (NFR-05, revised). With every edit on disk within half a second (and before
the window closes), a draft has nothing to protect. Drafts left by earlier versions are not dropped: "Recover unsaved
changes" still opens once after a repository opens with drafts, and the status bar's "N kept drafts" opens it. Restore
writes the draft into the file (pages directly, or into the open editor as one undoable change; diagrams by opening the
editor with the draft, which writes it), Discard deletes it. Opening a page or diagram no longer goes through the dialog
first. The workspace's draft service keeps only `list`, `reconcile` and `discard`, and writing a page leaves a kept
draft alone: it keeps the base it was typed on, so Restore merges it with the newer file instead of replacing it. This
path can go in a later release.

**Git.** Nothing counts unsaved pages any more (`WorkInProgressView`, "set aside" counts, the switch and merge flows).
Pending writes are flushed before each git operation, so git always sees what the user sees. A commit drops the marks
of the files it contains.

## Consequences

- The working tree is always what the user sees: AI agents, editors, terminals and GitEdit's own git actions agree. The
  Changes screen is the one place to review, and Discard there (or History) is how an edit is taken back after the
  page closed.
- Many more small writes: each one registers its echo (the watcher drops it), refreshes the page's tree entry, and the
  git status refresh (debounced 120 ms) follows. Writes never block typing; the session mirrors the text synchronously
  and writes on a timer.
- Undo stays per editor and session: Undo after reopening a page cannot go back past the reopen.
- `EditSessionState` is `{ writing, lastWrittenAt, deleted, overwritten, readOnlyReason, error }`; `PageEditSession`
  lost `save`, `flushDraft`, `resolveExternalChange`, `discardDraft`, `diskVersion` and `recovered`, and gained `flush`
  and `putBack`; `PageService` lost `unsaved` and `saveAll` and gained `flushAll` and `changeMarks`; `ChangeGroup` lost
  `unsaved`. `AiMarkView` is now `ChangeMarkView` with a `kind`. The diagram service lost the draft handle methods
  (`openDraft`, `flushDrafts`) and gained `registerWriter` and `flushWrites` (the open editor's writer, run before git
  operations and on window close); `DiagramSaveRequest.expectOid` stays the write's conflict check.
- The "This page changed on disk" and "This diagram changed on disk" dialogs, the restored-draft banner, the Read
  notice "Unsaved edits kept", the autosave setting and the unsaved dots are gone; their tests went with them.
- D-28's review-before-deciding dialog remains only for drafts written by earlier versions.
