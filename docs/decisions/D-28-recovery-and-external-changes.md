# D-28: Review before deciding: recovery drafts and changes on disk

Status: Accepted; drafts and the "changed on disk" dialogs are superseded by D-36 (every edit is written to disk; the dialog stays for drafts of earlier versions) · Date: 2026-10-08 · Refines: IMPLEMENTATION 3.4 "Recovery drafts", FR-REPO-09 handling

## Context

NFR-05 keeps unsaved edits as recovery drafts (app data, never the repository): written 1-2 s after typing stops and
when an editor closes, restored by the next editor. Two reports showed gaps:

- "Unsaved page edits and diagram edits are lost if the window is closed; there are no recovery drafts. Implement a
  recovery, but it must be possible to see all changes before deciding." On the desktop app, closing the window
  already flushed drafts (close guard), but **quitting** (Cmd/Ctrl+Q, `app.quit()`) stopped the host first and then
  asked the windows to flush into a dead host: whatever was typed in the last 1-2 s was lost. Restoring was silent:
  opening Edit took the draft over without showing it, and a draft whose file had changed on disk since opened with
  the external-change banner on top.
- "If the file changes on disk while it's open, you only find out when Save reports a conflict. When the open file
  gets changed, ask in a popup which version to take, in a side-by-side view." The page editor showed a banner
  (FR-REPO-09) with a link to the Compare screen; the diagram editor had nothing.

## Decision

**Drafts are written before anything stops.** Main asks every window with a renderer for its drafts (`before-close`,
answered with `setDocumentEdited(false)`, at most 3 s) both before a window closes and before the app quits, and only
then stops the host. It asks even when the window has not reported unsaved edits yet (that report trails the last
keystroke by a round trip).

**Recovery is reviewed before it is decided** ("Recover unsaved changes", `overlay=recovery`, `o.item` preselects):

- The dialog lists every kept draft that no editor has open (`pages.drafts`), of every kind, and shows the selected
  one side by side against the file on disk now, rendered or as source (`pages.draftDiff`, the markdown worker's
  page diff in `PageDiffPanel` with a fixed split layout), with the draft time and a note on how the two relate:
  unchanged; changed on disk with the edits applying cleanly (the right side shows the 3-way merge); changed in the
  same places (the right side is the draft; restoring replaces the newer version when saved); or deleted (restoring
  writes the draft back as the file, `pages.restoreDraft`).
- **Restore** opens the item's editor with the draft as unsaved changes (pages: Edit, undo history kept).
  **Discard** asks, then deletes the draft and leaves the file alone; **Discard all** does it for every item after one
  confirmation. **Decide later** (Escape) changes nothing. There is no "Restore all": restoring means opening an
  editor, and the app shows one page at a time.
- It opens by itself once after a repository opened with drafts left by an earlier run (`RecoveryPrompt`, only on a
  repository screen), and when Edit is opened on a page whose draft this run did not write or whose file changed
  since (`needsRecoveryReview`): the page stays in Read under the dialog. Drafts this run wrote (a page edited, left,
  opened again) restore silently, as before. Entry points lead back: the Read notice ("Review changes"), the status
  bar's "N kept drafts" button, and the tree's unsaved dot (it opens the page, whose notice links to the dialog).
- **Items are pluggable.** A `RecoverySource` (`overlays/recovery/items.ts`, `registerRecoverySource`) supplies
  `RecoveryItem`s (`kind`, `key`, `path`, `title`, `savedAt`, `renderCompare()`, `restore()`, `discard()`); pages
  are one source, diagram drafts add `kind: 'diagram'` with before/after images in `ComparePanes`.

**A change on disk while there are unsaved edits asks in a dialog** ("This page changed on disk", once per detection):
left "Your unsaved version", right "Version on disk" (`session.diskVersion()` + `pages.diffTexts`), rendered or
source. **Keep mine** keeps the edits (the next save replaces the disk version), **Take disk version** replaces the
text as one undoable change, **Decide later** leaves the banner, whose "Review changes" (and any save attempt) asks
again. A clean page still reloads silently. The dialog frame (`CompareDialog`) and its bodies (`PageDiffCompare`,
`ComparePanes`) live in `components/compare/` so the diagram editor uses the same layout with two images.

### The diagram side

**Diagram drafts live next to page drafts, not in them.** The page `DraftStore` is keyed by path and its list feeds
the page recovery source, and a slash-menu diagram has no path before its first Save; mixing them would have meant a
kind field in the host-validated draft contract and filtering everywhere. Diagram drafts are one JSON value each in
the app data store (`diagram-drafts/<repoId>/<64-bit hash of the id>`, under Electron `userData`, never in the
repository), written by `services/diagramDrafts.ts` for the real and the mock services alike. A draft records what it
belongs to (`DiagramDraftTarget`: a `file`, a tree `new-file` path, or a slash-menu `new` diagram as page + token), the
format, the blob the edits started from (`baseOid`), the time and draw.io's uncompressed XML. Its id is the path, or
`<page>#new-diagram-<token>`; the recovery key is `diagram:<id>`.

- **Writing.** The editor keeps a draft whenever its canonical XML differs from the baseline: 1.5 s after draw.io's
  last autosave event (the event carries the XML, so nothing has to be asked from the frame), at once on
  `pagehide`/`visibilitychange` and when the close guard asks (`diagrams.flushDrafts()` joins the page sessions in the
  renderer's `before-close` answer, so quitting waits for it too), and before the repository closes. Save, Discard and
  undoing back to the disk version drop it; leaving the editor without a decision keeps it (`release`). While an
  editor holds a draft (`openDraft`) it is not listed.
- **Recovery.** `recovery/diagramItems.tsx` registers `kind: 'diagram'`: the dialog lists diagram drafts with the page
  drafts (status bar count and the auto-open after a restart included). The comparison shows two pictures in
  `ComparePanes`: left the file on disk (its own image for `.drawio.svg`/`.drawio.png`, i.e. the export page, via the
  asset URL with `?v=<oid>`; the first page rendered by the hidden draw.io instance for a plain `.drawio`; "New
  diagram" or "Deleted on disk" placeholders), right the draft's first page from `diagrams.renderSvg`, with loading and
  error states and a note saying which page each side shows and how the disk moved since (`unchanged`, `changed`,
  `deleted`, `new`). Restore opens the editor with the draft as unsaved changes, baseline = the disk now (`expectOid`
  = the current blob, so saving replaces a newer version the user just compared; a deleted file is written back with
  `expectOid: null`). A tree "New diagram" draft reopens on its path; a slash-menu draft opens its page in Edit with
  the editor on the new diagram, and the first Save queues the Markdown that the page's editor inserts at its caret
  (the page editor that asked originally is gone). Opening the editor on a file with a draft this run did not write
  goes to the dialog first, as for pages.

**Changes on disk while the diagram editor is open.** The editor registers its file with the workspace worker's watch
pipeline (`diagrams.track` → `trackOpen`, the same `open-file` reactions pages use, FR-REPO-09). Our own writes never
count: `saveBytes` registers echoes, the worker updates the tracked blob on save, and the editor ignores the blobs it
wrote itself.

- No unsaved changes: the editor takes the new version silently and says "Reloaded: the file changed on disk". It
  uses draw.io's embed `merge` action (`DrawioClient.merge`), which patches the difference in and keeps the open page
  and view; if the result is not the disk version, it falls back to `load`.
- Unsaved changes: "This diagram changed on disk" (`DiagramDiskChangeDialog`, `CompareDialog` + two pictures): left
  "Your unsaved version" (the editor's XML rendered), right "Version on disk". **Keep mine** keeps the changes and
  moves `expectOid` to the disk blob (the next Save overwrites it), **Take disk version** loads the disk XML (draw.io's
  Undo does not bring the old version back; the dialog says the changes are dropped), **Decide later** leaves a
  warning with "Review changes" in the header and Save asks again. A Save that fails with `CONFLICT` opens the same
  dialog instead of an error.
- Deleted or renamed by another app: with unsaved changes the dialog asks (Keep mine writes the file back on Save,
  Discard my edits closes the editor); without, the header says "Deleted on disk. Save puts it back." and Save stays
  enabled.
- There is no cell-level 3-way merge of diagrams yet (deferred with FR-DIO-10): it is mine or theirs.

## Consequences

- Nothing typed is lost by closing the window or quitting; a crash loses at most the 1-2 s before the idle draft.
  `apps/e2e/tests/electron/flows-recovery.spec.ts` quits and closes right after typing and finds the drafts on the
  next start.
- Restoring never happens unseen, and a draft over a changed file is restored only after the user compared it with
  the new version; the editor no longer raises a second "changed on disk" question for it.
- `PageService` grew `drafts`, `listDrafts`, `draftDiff`, `restoreDraft`, `discardDraft` and `diffTexts`, and
  `PageEditSession` grew `diskVersion`; `DraftService.list` reports each draft's base blob. Mock and real services
  implement them; the mock seeds drafts with `seedDrafts` (dev:web `?drafts=1`).
- Closing a window or quitting waits for one renderer round trip (at most 3 s when a renderer hangs).
- Diagrams: `DiagramService` grew `openDraft`, `drafts`, `listDrafts`, `draft`, `discardDraft`, `flushDrafts` and
  `track`; `DiagramSaveRequest.expectOid` may be `null` (write a deleted file back). The mock seeds a diagram draft with
  `seedDiagramDrafts` (dev:web `?drafts=1`) and plays other apps with `mock.writeDiagramExternally`.
  `apps/e2e/tests/electron/flows-diagram-recovery.spec.ts` quits and closes right after a diagram edit, restores and
  discards on the next start, and writes the open file from outside (take disk, keep mine + save, silent reload).
