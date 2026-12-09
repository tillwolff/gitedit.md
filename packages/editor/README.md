# @gitedit/editor

The page editor: WYSIWYG mode (ProseMirror) and Source mode (CodeMirror 6) as two views of **one canonical
document** from `@gitedit/md-bridge`, with input rules, slash menu, selection toolbar, block handle, tables, node
views (code, Mermaid, math, raw blocks, images, tasks, alerts, details, front matter), link picker, rich paste,
image/file paste and drop, find and replace, and Checks problems (underlines, problem card, F8 navigation, fixes;
FR-CHECK-06..08) (D-07, D-08, IMPLEMENTATION 3.4). **Status: implemented.**

## Using it (page screen)

```ts
import { createEditor, mermaidPreviewFrom, mathPreviewFrom } from '@gitedit/editor';
import { createCanonicalDocument } from '@gitedit/md-bridge';

const doc = createCanonicalDocument({ text, encoding, baseBlobOid, history: draft?.history, selection: draft?.selection, style });
const editor = createEditor({
  parent,                        // fills it; the editor scrolls itself
  document: doc,
  mode: 'wysiwyg',               // or 'source'
  path: 'docs/guides/deploy.md', // page RelPath (relative images and links)
  style,                         // RepoStyle (FR-EDIT-03)
  host: {
    suggestLinks: (q) => quickOpen.pagesAndHeadings(q),  // FR-EDIT-10, hrefs relative to the page
    insertAsset: (file) => workspace.planAsset(file),     // FR-EDIT-12 → { markdown }
    assetUrl: (relPath) => gitEditAssetUrl(repo, null, relPath),
    renderMermaidPreview: mermaidPreviewFrom(mermaidHost, { theme: () => colourScheme() }), // @gitedit/render
    renderMathPreview: mathPreviewFrom(createKatexRenderer()),
    trustedHtml: (html) => trustedHtml(html),             // the app's `gitedit-html` Trusted Types policy
    createDiagram: () => openNewDiagram(page),            // optional; hides "draw.io diagram" when absent; resolves after the diagram's first save
    diagramFormat: () => diagrams.defaultFormat(),        // optional; the format the draw.io item names (default `.drawio.png`)
  },
  position: target ?? undefined, // { selection?, topOffset? } (FR-EDIT-01)
  spellcheck: { enabled: true, languages: ['en-US'] },
});

editor.events.subscribe((e) => {
  if (e.type === 'change') session.update({ edits: e.edits, text: e.text, selection: e.selection, history: doc.serializeHistory() });
});
editor.state.subscribe((s) => onCursorChange(s.cursor));          // "Ln 47, Col 2", dirty, canUndo, mode
editor.setMode('source');                                         // keeps caret and the top visible block
onPositionChange(editor.position());                              // { selection, topOffset } for the next mode
editor.replaceText(diskText);                                     // "Load from disk": one undoable change
session.incoming.subscribe((e) => doc.reload(e.text, { addToHistory: false })); // clean external reloads

// Checks (FR-CHECK-06..08): offsets in the current canonical text; the editor maps them through every edit.
editor.problems.set(problems.map((p) => ({ id, from, to, severity, rule, message, fixes: [{ label, edits }], actions: [{ id: 'ignore-once', label: 'Ignore once' }] })));
editor.problems.state.subscribe(({ count, activeId }) => …);
editor.problems.reveal(id, { openCard: true });                   // Problems panel → select, scroll, card
editor.problems.applyFix(id, 0);                                  // one undo step (userEvent 'input.fix'); false when stale
editor.events.subscribe((e) => {
  if (e.type === 'problem-action') onAction(e.id, e.action);       // card buttons: ignore, add word, … (app: ChecksService)
  if (e.type === 'problem-fix') onFixed(e.id, e.fixIndex);         // a fix button applied fix e.fixIndex
  if (e.type === 'problems-changed') onEdited(e.ids);              // edits touched these: no longer shown
});
editor.setNativeSpellcheck(false);                                // own spelling results shown: no double underlines
```

- The editor never writes files and leaves `Mod-S`, `Mod-P` and `Mod-/` to the global command layer (CodeMirror's
  `Mod-/` toggleComment is not bound). The app's edit session writes every change shortly after it is made (D-36);
  the bytes are `doc.encodeBytes()` (original EOL and BOM, FR-EDIT-16).
- Read mode is rendered HTML (`@gitedit/render`). Switching Read → Edit passes the Read block's `data-src-from` as
  `position.topOffset`; Edit → Read uses `editor.position().topOffset`.
- `chrome: false` turns the built-in chrome off; the app then renders it from `EditorViewState` (rects are measured
  after paint) and the `*-request` events. The problem card is part of the chrome (decorations, keys and `reveal`
  work without it).
- Problems live in the controller: a new controller (a page opened again) starts without problems, so the app sets
  them after `createEditor`. `set` may be called at any time, also from a `doc.changes` listener that runs before the
  editor's own (offsets are then taken as offsets of the new text and views update once the change reached them).
- Styles: `ensureStyles(document)` is called on mount (an inline `<style>`, allowed by the CSP's
  `style-src 'unsafe-inline'`). Colours are the `@gitedit/ui` tokens (`--ge-*`, load `@gitedit/ui/tokens.css`).
- Text size: set `--ge-ed-text-scale` (default `1`) on an ancestor to scale page text (paragraphs, headings, tables,
  footnotes, code in code blocks, raw blocks, front matter, math previews, and the Source editor with its line height
  and line numbers). The chrome (toolbar, menus, pickers, the problem card, code block bars) keeps its size. Font
  sizes rather than CSS `zoom`, because ProseMirror and CodeMirror map pointer and caret coordinates themselves
  (the app sets it from Settings "Text size", `packages/app/src/screens/page/edit/edit.css`).
- Images from other websites: `host.remoteImages()` returns the app's gate (`{ mode, isLoaded(url), load(url | null) }`,
  structurally `RemoteImageGate` of `@gitedit/render/dom`); call `refreshImages()` when it changes.

## How it works

**One document, two views.** `CanonicalDocument` (md-bridge) holds the text, the selection and the only undo history.

- *WYSIWYG* (`internal/wysiwyg.ts`): `dispatchTransaction` applies the transaction (with plugin-appended ones), prints
  it synchronously through `doc.applyTransaction` (format-preserving printer → one canonical batch), adopts a
  corrective projection in the same dispatch (`syncTransaction`, then the state is given the projection's own node
  identity, so the next print starts from the projection; the caret goes back to the offset it was printed at,
  `result.offsetOfAfter`, so the next keystrokes land where the user was typing), updates the view and mirrors the selection
  (`pmToOffset`). Canonical changes from elsewhere (Source, undo/redo, reloads, link rewrites) re-project through
  `syncTransaction`; unchanged blocks keep their nodes and DOM.
- *Source* (`internal/source.ts`): a CodeMirror view over the same text (`lang-markdown` + `language-data`, Lezer for
  highlighting only; canonical text is LF, so Lezer only sees LF). Its transactions go to `doc.dispatch`; canonical
  changes are mirrored with an annotation. No CodeMirror `history()`.
- *Undo/redo* (FR-EDIT-15): `Mod-Z` / `Mod-Y` / `Mod-Shift-Z`, the browser's `historyUndo`/`historyRedo` input events
  and nested editors all call `doc.undo()` / `doc.redo()`; the visible view re-projects and takes the restored
  selection.
- *Mode switch* (FR-EDIT-01): the hidden WYSIWYG view is not re-projected per keystroke; it syncs when shown. The
  caret is the canonical selection (a caret inside markup snaps to the nearest text position, inside a raw block it
  selects the block); scroll is anchored on the top visible line (`topVisibleOffset` → `scrollToOffset`). Mode changes
  are announced through `aria-live`.

**Editing features**

| Area | Implementation |
| --- | --- |
| Input rules (FR-EDIT-04) | `# `…`###### `, `- `/`* `/`+ `, `1. `/`1) `, `- [ ] `/`- [x] `, `[ ] ` in an item, `> `, ```` ```lang ```` + space or Enter, `---`/`***`/`___`, `**bold**`, `` `code` ``. New nodes carry no style attributes: the printer writes the repo style (`* ` makes the repo's `-` list). Backspace right after a rule undoes it. |
| Slash menu (FR-EDIT-05) | "/" at the start of an empty paragraph (or the handle's "+"): ARIA listbox controlled by the editor (combobox: `aria-expanded`, `aria-controls`, `aria-activedescendant`), two columns, prefix-then-substring filter, ↑↓ ←→, ↵/Tab, Esc keeps the "/". The query is removed and the block inserted in one transaction. Items per Edit.md §4.3 (draw.io only with `host.createDiagram`, its hint the format `host.diagramFormat` names). |
| Selection toolbar, block handle | Edit.md §2.3 a/e: "Text ▾" block-type menu, B / I / S / code / link with `aria-pressed`; roving tabindex; `Alt-F10` focuses it (else the table toolbar, else the block handle), Esc returns. Handle: "+" inserts a paragraph with "/" below; grip click opens the block menu (turn into, move up/down, delete), grip drag moves the block (ProseMirror drag with a node selection); `Alt-↑/↓` moves blocks by keyboard. |
| Lists | `prosemirror-schema-list` logic ported for `list_item \| task_item` (not a dependency): Enter splits (new task items unchecked; at the start of a task the new one is the empty task above, the task keeps its state), empty item lifts out (the rest of an ordered list split by that, Shift-Tab or Turn into paragraph numbers on from the items in front), Tab/Shift-Tab indent/outdent, Backspace at an item start outdents; Backspace on an empty line right after a list (Enter twice at the end of an item) deletes it and returns to the end of the list's last item, joining the rest of the list that the Enter (or Shift-Tab, or Backspace at an item's start) split off back on, as tight or loose as the list was (a list of its own after it stays apart, also after the split was undone or edited away in Source mode; ProseMirror would wrap the line into a new item, which the next Backspace lifted out again). A correction that only changes a list's `tight` (the blank line in front of an empty first sub-item, and its removal once the sub-item has text) keeps the caret where it is, also on an empty line. Split nodes never copy a `blockId` (plus an `appendTransaction` that clears later duplicates). |
| Tables (FR-EDIT-06) | `prosemirror-tables` (`tableEditing`, `goToNextCell`, add/delete/move rows and columns); a plugin keeps GFM shape (first row header cells, column alignment from the header, no spans). Tab in the last cell and Enter in the last row add a row. Table toolbar with alignment and "Format table" (`formatBlock`, Q-06). Spreadsheet paste: `text/html` tables (paragraphs, divs and list items in a cell joined with a space), TSV fallback; cells into an existing table via `prosemirror-tables` (HTML, TSV and Markdown tables alike). Anything else pasted into a cell goes in as one line (blocks joined with a space; also paragraphs or a list copied in the editor, and HTML holding a table and other blocks), so the table is never split. |
| Code blocks (FR-EDIT-09, FR-MD-06) | Node view with a nested CodeMirror (grammar loaded lazily from `@codemirror/language-data`, highlighted with the `--ge-syntax-*` colours, the same as Read mode, D-39), language button (`aria-haspopup="listbox"`) opening a searchable listbox (the search matches names, aliases and file extensions, an exact name or alias first, then an exact file extension, then names starting with it, so `ts` or `sh` and Enter pick TypeScript or Shell, `py` Python and `text` Plain text, not LaTeX, whose extension it also is, `matchLanguages`; it opens on the block's language however it is written, ```` ```bash ```` as Shell, ```` ```py ```` as Python, `languageIndex`, and choosing that language again keeps the block as written; ↑ from the first language reaches "Plain text (no language)", which removes it; every language is written as one word: its name in lower case, `javascript`, `html`, `c++`, which Read mode's highlighter and GitHub know too, a name of several words as its first one-word alias, `lisp`, else with hyphens, `ms-sql`, which `findLanguage` reads back; JSON-LD is `jsonld`, as on GitHub, and CQL `cassandra`, since Read mode reads `cql` as Cypher), Copy. `mermaid` turns the block into a Mermaid block. Arrows flow in and out; Esc selects the block; Enter on a selected block goes back in; Mod-Enter exits below, also on the selected block (and on a selected rule or image: a new paragraph below it takes the caret). |
| Mermaid (FR-EDIT-07) | Code + live preview side by side (`host.renderMermaidPreview`, debounced 300 ms, aborted when outdated), errors as "Line N: message", starter templates (flowchart, sequence, class, state, ER, Gantt) from the block and from `insertBlock({ template })`. |
| Math (FR-EDIT-08) | Display math: nested editor + KaTeX preview. Inline math: rendered atom; click or Enter opens a popover (TeX + live preview; Enter applies, empty deletes). A host whose renderer loads lazily calls `refreshMath()` once it is there: formulas rendered before show their TeX as an error until then. |
| Raw blocks (FR-EDIT-14) | Dashed "Raw Markdown · not standard GFM, so it is kept exactly as written" (HTML, link definitions labelled accordingly); "Edit source" / Enter opens a CodeMirror box; Esc, Mod-Enter, Done or blur writes the source verbatim (`setNodeMarkup`), one undoable change. |
| git's conflict regions (FR-GIT-03, FR-GIT-07) | md-bridge's `raw_block` of kind `conflict` (a region the checks' finder found with the page's marker length, passed in as `createCanonicalDocument({ conflicts })`; in a file git reports as conflicted also marker lines left without their region) shows as Read shows it: render's `conflictHast` markup (`@gitedit/render/conflicts`, the note, each marker line, each version framed) built as DOM without `innerHTML` and styled by render's `.ge-conflict*` rules. It is atomic and not editable, with no buttons; Backspace or Delete next to it selects it first (as for a raw block), the next press deletes the whole region as one undoable change, and edits around it print as before. Markers inside fenced code stay code. |
| Images (FR-EDIT-19, FR-EDIT-12) | Page-relative `src` resolved to `host.assetUrl`; select → resize handle (pointer) or `Alt-Shift-←/→` (keyboard); `<img width>` is written only after a resize; an existing `<img>` tag only gets its `width` attribute spliced (`setImgWidth`). An HTML block that is only an `<img>` tag (what an image alone in its paragraph prints as once resized) shows as a block image with the same handle and popover, not as raw source; the tag ends at its first `>` outside a quoted value, so alt text such as `Sales > costs` keeps it an image (`imgTagSource`). Enter / double-click: alt text popover ("Original size" removes the width; on an `<img>` tag they change only its `alt`, `width` and `height` attributes, `setImgAttr`, found where an attribute starts as an HTML parser reads the tag, never in another attribute's value such as `alt="Full width banner"`). draw.io diagrams (`.drawio`, `.drawio.svg`, `.drawio.png`) show an "Edit diagram" button on hover or selection; a click on the diagram or the button emits `diagram-edit-request` with the repository path (FR-DIO-05). `refreshImages(paths?)` re-resolves image URLs after an asset changed (without paths it also asks `host.remoteImages` again). Images from other websites (`http(s)` written in the page, `![]()` and `<img>`, Q-28): decided, loaded and keyed by the URL the browser resolves, as in Read mode (a Markdown URL encoded like Read's HTML, `//host` as `https:`, then `new URL(src, baseURI)`, so `https:host/x`, `https:/host/x` and `https:\host\x` count too; an `<img>` tag's `src` with its character references decoded); an `http(s)` src that is no valid URL loads nothing. With the host's gate on `click-to-load` the image gets no `src` and a placeholder button shows instead (image icon, alt text, "Image from cdn.example. Press to load", hint "Press to load this image from cdn.example"; the first waiting image also offers "Load all images on this page" when more wait); a press, or Enter on the selected image (read-only too), loads it and every image with that URL and calls `gate.load` with the resolved URL (the key Read mode uses too, so an image loaded in one view is loaded in the other); the page text never changes. Paste and drop of files go through `host.insertAsset`, and the Markdown it returns goes where the files were pasted or dropped (D-36, `internal/file-places.ts`: on a slow disk that place is kept in canonical offsets per page document, shared by every editor on it, and in the view's document while they are written). A selection made meanwhile is never replaced (one the files land next to keeps what it held), nor is text typed or a file landed inside a selection the files were pasted over, nor are overlapping selections pasted over (each paste goes in front of its own); selected table cells are replaced only when the user has exactly them selected as the files land, else the files go to the start of the top-left cell; a gap cursor gets them in a new paragraph, an empty paragraph in front of what was typed there, a caret whose text was deleted up to a table, code block, list or quote in a new paragraph in front of that block; a place that became part of a code block takes them just after it, a caret in front of the front matter just after that (a selection there is replaced); select all replaces the whole page wherever the selection is when the files land (also in Source or after `destroy()`), unless anything was inserted in the page meanwhile (then the files go in front of it); text deleted at a caret comes back on the same side of it when undone or redone; files pasted at the same place (caret, selection or selected block) land in paste order, whichever is written first, also across an undo and redo of one of them, an editor closed and opened again, and two editors on the page (a caret at the start of a selection is a place in front of it). While Source is shown, or after `destroy()` with the document still open, the printed paste is applied to the canonical text as one edit at that place, so its selection maps exactly and stays the user's. A keystroke maps the pending places in O(places × steps) and converts a place to canonical offsets again only when it changed the place or its textblock, or the printer could have made its edit at the place's offsets instead (over equal characters), so typing elsewhere converts nothing, also in a long list or table; with no file being written nothing runs. Limits: without the view's place a gap or selected block inside a list, quote or table lands after its top-level block; a whole-text `reload` is one edit, so a place inside the changed text goes to its start (as the caret does); an undo that puts back text deleted and retyped at a caret in one step, or deleted inside a run of equal characters, can put the files one character off; a write that never settles keeps its place and one `doc.changes` listener until the document is dropped (the destroyed editor only while the host holds the write). "Image or file" opens `host.pickFiles` (default: a file input). "Download into repo" (F15, FR-ASSET-01): the image popover of an image from another website offers it when the host has `downloadImage`; the host stores a copy and returns its page-relative `src`, and every image of the page that loads that resolved URL (`![]()`, a reference image, which becomes inline, and `<img>` tags, whose other attributes stay) points at it as one undo step (`pointImagesAt`); alt text typed meanwhile is kept; a failure shows under the button (and as an `error` event). |
| Links (FR-EDIT-10) | `Mod-K` / toolbar: link picker (combobox over `host.suggestLinks`, or a typed URL); new links are inline links; an unchanged target keeps a reference link a reference link; editing the text of an `<https://…>` or `<name@host>` autolink edits its target while the text is still one (`autolinkTargets` plugin, which also keeps the link on the next typed character when it rewrites the target, so a URL typed over the old one stays one link; new text from the link form makes an inline link instead); a URL pasted over a selection links it; text typed over a link's selected text (all of it, or its end) stays in the link, and so does what is typed right after it until the caret moves (a reference link keeps its reference, and a shortcut or collapsed one typed over becomes `[new][old text]`); `Mod`-click emits `navigate`. |
| Paste (FR-EDIT-11) | `paste.ts`: HTML parsed inertly (`hast-util-from-html`, the parser of `rehype-parse`) → cleanup rules (Google Docs guid wrapper and style spans, Word `mso-list` lists / `o:p` / Ignore markers, Confluence code panels / info macros / inline tasks, Notion to-dos, scripts, unsafe links and `data:` images dropped) → `hast-util-to-mdast` → `mdastToSlice` (repo style, no ids). Plain text that looks like Markdown goes through `markdownToSlice`; our own copies use ProseMirror's slice (ids stripped); `Mod-Shift-V` pastes plain text. |
| Problems (FR-CHECK-03, 06, 07, 08) | `editor.problems` (`internal/problems*.ts`, `problem-card.ts`): problems are kept in canonical offsets (`ProblemStore`) and mapped through every canonical change with `mapRange`, eagerly (also while the WYSIWYG printer runs); an edit that touches a problem's range (adjacent edits too) removes it and reports it once (`problems-changed`, after the `change` event); removed problems (and one a fix resolved) are kept with a 64-bit hash of the text before the edit, at most 100 texts and 5,000 problems, and a change that restores that text (undo, redo) shows them again (B8); `set(problems, { known })` forgets kept problems whose ids are neither shown nor `known` (the app passes the ones it still lists). Fix edits are mapped one by one; an edit at one of them makes that fix stale. WYSIWYG: a ProseMirror plugin with a `DecorationSet` built through `offsetRangeToPm` (md-bridge): inline decorations (`ge-ed-problem ge-ed-problem--error\|warning\|info`, `data-problem`, own wrapper per problem) inside code, Mermaid and math blocks too, where the node view's nested CodeMirror draws the inner decorations as marks with the same classes and `data-problem` (F34: underline, active highlight, hover card); node decorations (`ge-ed-problem-block…`) for raw blocks, front matter and a problem over a code block's fences; a link destination shows on the link text. Mapped on typing; rebuilt on bridge transactions (undo/redo, Source edits, fixes, reloads, corrective prints), mode switches and plugin-state resets. Source: a `StateField` of mark decorations mapped through every mirrored change. `set` diffs against the shown problems (unchanged ones keep their decorations; small changes are patched). The active problem gets a background highlight. Card (board Problems): severity, rule id (mono), "x of y" with previous / next, message, fix buttons (the first primary), actions; opens after 350 ms of hover on an underline (closes 300 ms after the pointer left), with `Mod-.` (problem at the cursor, focus on its first fix), F8 / Shift-F8 (next / previous, also from inside the card and nested code editors) and `reveal(id, { openCard })`; Escape closes it and returns focus; it closes when the selection moves on or the problem goes away, and follows scrolling (each new card is placed after the view scrolled to its problem, so F8 held down never closes it). Fixes verify the problem's text and the fix's replaced text, apply as one history event (`input.fix`), put a caret that was at the problem after the fixed text and emit `problem-fix`; actions emit `problem-action`. `setNativeSpellcheck(on)` sets the `spellcheck` attribute of both surfaces live. |
| Find and replace (FR-EDIT-17) | `Mod-F` / `Mod-H` find bar: `prosemirror-search` in WYSIWYG (replacements are transactions, so they are printed), `@codemirror/search` in Source; match count, case, regexp; Esc closes it from any of its fields and buttons. A replacement keeps a link (or another non-inclusive mark) that the first and last matched characters both carry, also at the end of the link text; replacing the whole text of `[text][ref]` keeps the reference (md-bridge prints `[new][ref]`, and `[new][text]` for `[text]` or `[text][]`). |
| Other node views | Task checkboxes (each named "Done: " and its task's text, a line break read as a space, inline math as its source, an image as its alt text, also one written as an `<img>` tag, syntax shown as written, `[[Setup guide]]`, as its source; Mod-Enter in a task checks or unchecks it when the caret's innermost item is that task, not in a plain sub-item or a table cell inside it, `toggleTask`), alert type select, `<details>` summary field, front matter shown read-only (edited by the properties form, FR-EDIT-13). Backspace or Delete next to the front matter never deletes it (an empty line next to it goes instead); next to a raw block it selects the block first, so the next press deletes it (also Delete at the end of a list or a quote right before a raw block, which ProseMirror would wrap into a new item or into the quote). An alert stays a top-level block (GitHub shows one only there): Delete at the end of a block, a list or a quote right before an alert selects the alert first in the same way (an empty block right before it goes instead), so it is never lifted out of the alert, and Backspace at the start of an alert lifts its first block out of it, as after a paragraph; neither wraps the alert into the list or the quote. |
| Keyboard and a11y (FR-EDIT-18, NFR-11) | Everything above works without a mouse; hover hints "Press to …"; `role="textbox"` + `aria-multiline`; previews `role="img"` with labels; focus rings; `spellcheck` and `lang` from the options. |

## Layering

- DOM package. Imports `prosemirror-*`, `@codemirror/*`, `@lezer/highlight`, `hast-util-*`, `@gitedit/md-bridge`,
  `@gitedit/markdown`, `@gitedit/text`, `@gitedit/platform`. No `react`, `@gitedit/ui`, `@gitedit/app`, `electron` or
  `node:*` in `src/`; `@gitedit/render` is reached through `host` (structural `MermaidRendererLike`/`MathRendererLike`),
  except its DOM-free `./conflicts` entry (the conflict block's markup, as hast).
- No `innerHTML` except for trusted renderer output (KaTeX, sanitized Mermaid SVG), passed through `host.trustedHtml`.

## Tests

| Command | What |
| --- | --- |
| `pnpm vitest run --project editor` | jsdom: 12 files, 508 tests — commands and every input rule (bytes, projection in sync, undo restores), list editing (Enter, Backspace, Tab and Shift-Tab in loose and tight lists, in quotes, alerts and tasks, typing after them, undo and redo), editing sessions over lists (`list-sequences.test.ts`: random sequences of Enter, Tab, Shift-Tab, Backspace, Delete, typing, Turn into list, undo, redo, Source edits and pastes over tight lists at the top level, in quotes, alerts and items, as tasks and numbered, plus the sessions they found; after every step the bytes, the projection and the view agree, the blocks around the list keep their bytes, text typed into a line that has text changes no other byte (also after Source edits and pastes), and no correction turns an empty sub-item into text or a heading or a task into a list item; once the empty items have text no blank line the printer wrote for an empty sub-item stays, undoing everything gives the original bytes back and redoing it the session's; `ED_LIST_RUNS` (300), `ED_LIST_SEED`), slash menu (combobox ARIA, keys, Esc), modes (CRLF + BOM byte round trip, undo across mode switches, caret mapping, external edits, read-only, Enter in Source and the text typed after it as one undo step), tables, node views (nested CodeMirror, language picker, Mermaid preview and errors, math, raw block editing, image resize / `<img width>` splice, alt text, click-to-load images from other websites (placeholder, no `src`, press / Enter / "Load all", `refreshImages` after a setting change, `https:host` / `https:/host` / backslash spellings and raw `<img>` waiting, gate keys as Read mode's for non-ASCII, spaces and entities), tasks, alerts, details), paste cleanup per source app and paste into the editor, pasted files on a slow disk (`paste.test.ts`: where each file lands while the user types, selects, switches to Source, undoes or closes the editor, or a second editor pastes too; carets, selections, gaps, empty paragraphs, code blocks, tables, lists and front matter; paste order whichever is written first; no conversion per keystroke for files pending elsewhere, also in one long list or table), find/replace in both modes, git's conflict regions (`conflicts.test.ts`: Read's markup, Backspace/Delete select first then delete the region, undo, typing around it, leftover lines in a conflicted file, setext heading, nested quote and code kept as Markdown), every page of the fixture repository opened, switched, edited (typing, Enter, bold) and undone byte for byte, and problems (`problems.test.ts`, 46 tests: decorations and classes in both modes, link destinations on link text, node decorations, `set` diffing and invalid input, overlaps, mapping through typing in both modes, removal and `problems-changed` once, undo/redo and app edits, a corrective projection, underlines and reveal after Enter right before a space (the new paragraph keeps the space ProseMirror shows), mode switches and `set` in the hidden mode, fixes byte for byte with one undo step and the projection in sync, multi-edit fixes, stale / unknown / read-only fixes, caret after a fix, `reveal` in both modes and in code blocks, F8 order and wrap, the card's content, hints, focus, buttons, events, arrows, refresh and closing rules, a card opened while the previous one is still being placed (F8 held down) waiting for the view to scroll, hover with a delay, no card without chrome, `set` from a change listener during WYSIWYG printing, Source typing, undo and fixes, `set` from the editor's own `change` event (both views rebuilt once they took the change), typing into the active problem, native spellcheck, the store's mapping rules, problems brought back by undo and redo (B8), and problems inside code, Mermaid and math blocks underlined in their nested editors, moved by typing there and highlighted when active (F34)). |
| `pnpm --filter @gitedit/editor e2e` | Playwright (Chromium) against the dev harness `packages/editor/dev` on **http://127.0.0.1:5328** (`pnpm --filter @gitedit/editor dev`; `?page=big` = 1,000-line page, `?mode=source`, `?problems=demo` = the Problems board's examples, 500 problems with `page=big`): real typing + undo/redo, input rules, slash menu + table + Tab, Esc, selection toolbar + Alt-F10 roving + link picker, code block nested editor + Esc/Enter + language picker, raw block editing, block handle ("+", grip menu, drag), mode switch with caret + undo across modes, Enter in Source and the text after it undone in one step, Source mode's selection toolbar with the app's Agent button (`?agent=1`), `insertText` (IME-commit path), NFR-03 benchmark; `problems.spec.ts`: underline styles against the tokens (wavy red / wavy amber / dotted grey, the link's own underline gives way, block outline), the hover card (content, position, stays under the pointer, no focus change, closes on leave), fix buttons (text, one undo step, `problem-fix`), "Ignore once" (`problem-action`), typing into a problem, F8 / Shift+F8 / the card's arrows / Mod+. / Escape, Source mode, an underline inside a code block and its card (F34), and NFR-03 with 500 problems. 20 tests, about 55 s. |

NFR-03 (`e2e/editor.spec.ts`, 1,007-line / 20 KB page, 252 keystrokes at ~15 keys/s in four places, headless
Chromium on a shared 4-core laptop): editor dispatch (printer, canonical change, view update) p50 1.3 ms, p95 3.2 ms
(printer alone p50 0.7, p95 1.7); keydown → dispatch done p50 5–6 ms, p95 8–8.5 ms (includes the browser’s
keypress/beforeinput/DOM-mutation handling); rendering of that frame p50 5 ms, p95 7–8 ms; **frame work (input +
render) p50 10–11 ms, p95 14–14.6 ms < 16 ms** (5–8 of 252 keystrokes over 16 ms). End-to-end latency including the wait
for the next frame (up to 16.7 ms at 60 Hz): p50 12–14 ms, p95 17–23 ms, max 36 ms. Numbers are written to `test-results/nfr03-latency.json`.

NFR-03 with **500 problems** on the same page and keystrokes (`e2e/problems.spec.ts`, `test-results/nfr03-latency-problems.json`
in the Playwright working directory, `apps/e2e`), two runs on 2026-10-11 next to the plain benchmark of the same run:
frame work p50 4.2–5.0 ms, **p95 5.0–7.8 ms** (plain page: p50 3.0–3.2, p95 3.6–4.0), 0 frames over 16 ms; editor
dispatch p50 2.6–3.1 ms, p95 3.2–5.0 ms (plain: 1.8–1.9, 2.2–2.4). The ~1 ms is ProseMirror's per-child decoration
lookup (`DecorationSet.forChild` scans the decorated top-level children) plus mapping the problems and the hidden Source
view's marks. Setting 500 problems: 3.2 ms (the same list again: 0.3 ms; clearing: 2.3 ms); F8 to the next problem
with its card: 4.1–4.3 ms; mode switches 10–15 ms (the same range as without problems).

## Known limitations

- **Empty task items** have no GFM encoding: md-bridge writes `- [ ]`, a list item that shows "[ ]" in other
  renderers until text is typed (then `- [ ] text`, without a trailing space; md-bridge README, "Empty task items").
- History grouping follows md-bridge: a space typed next to an existing space can start a new undo step.
- A `<details>` group needs body content to have an encoding, so "Details" inserts a selected placeholder paragraph.
- Paste: Word lists are rebuilt from `mso-list` levels (numbering style from the marker text); Google Docs/Word
  colours, fonts and sizes are dropped by design; pasted `data:` images in HTML are dropped (the clipboard files are
  inserted through `host.insertAsset`).
- jsdom has no layout: chrome positions and scroll anchoring are covered by the Playwright suite only.
- The dev harness and the e2e suite are not part of `tsc` (`tsconfig.json` includes `src` and `test`): the harness
  imports KaTeX and CSS by relative path from sibling packages for development only.
- The Mermaid preview in the block editor depends on the app's Mermaid sandbox (`createMermaidHost`); the harness
  uses a stand-in renderer.
- Problems: an edit that removed a problem gives it back only when a later change restores that exact text (an undo
  or redo); text typed back by hand that differs anywhere else leaves it to the app (B8). In WYSIWYG a problem inside
  a raw block or front matter, or over a code block's fences, marks the whole block, and several problems on one such
  block share one `data-problem` (the card shows one; F8 reaches each). A problem whose range
  shows nothing in WYSIWYG (only blank lines) has no underline there but is still navigable. A fix is always its own
  undo step: md-bridge's history never joins typing to a preceding fix (`input.fix`).

## TODO

- [x] Problems: decorations in both modes, mapping and removal, card, F8 / Shift-F8 / Mod-., fixes, actions, native
      spellcheck switch (FR-CHECK-03, 06, 07, 08).
- [x] Change marks (D-34, D-36): `setChangeMarks` (FR-AI-27, FR-REPO-09: `EditorChangeMark` of kind `ai` or
      `external`; a bar beside changed blocks in WYSIWYG, a gutter bar per changed line in Source, purple for AI and a
      dashed `--ge-external-change` bar for changes made outside GitEdit.md, with the hover card "Changed by … · time" /
      "Changed outside GitEdit.md · time" and "Marked until you commit."; `test/change-marks.test.ts`). Typing never
      waits for the marks: the editor moves its copy through every change and the views map their bars, so a list
      that only moved costs nothing; bars are rebuilt at most once per frame when marks are added or removed or an
      edit touches one, and a hidden Source gutter only when Source is shown.
- [x] AI (D-34): `setSelectionActions` and the `selection-action` event (FR-AI-32: "Agent" at the end of the selection toolbar); AI edits arrive as `input.ai`, their own undo step
      (`test/change-marks.test.ts`). Source mode shows the same toolbar with the app's buttons alone over a non-empty
      selection (F12: above it, following the scroll, Alt-F10 and Esc like WYSIWYG; `e2e/editor.spec.ts`).
- [x] git's conflict regions (FR-GIT-03, FR-GIT-07): atomic, non-editable blocks with Read's markup; leftover marker lines in a file git
      reports as conflicted (`test/conflicts.test.ts`). The app passes the finder when it opens the session; when git's facts
      change while the page is open, the app changes the document's (md-bridge `setConflicts`) and `syncProjection` shows
      the page re-projected with them.
- [ ] Localized chrome strings (card labels, hints and announcements are English; the app's problem messages and
      button labels are passed in).
- [ ] With `chrome: false`, an event that lets the app draw its own problem card (`problem-request` with a rect).
- [x] Problems inside code, Mermaid and math blocks underlined in the nested editor instead of marking the whole
      block (F34).
- [x] Undo (and redo) of an edit that removed a problem brings its underline back (B8).

## Requirements

FR-EDIT-01, FR-EDIT-04 … 12, FR-EDIT-14, FR-EDIT-15, FR-EDIT-17, FR-EDIT-18, FR-EDIT-19, FR-MD-06, FR-GIT-03, FR-GIT-07, FR-CHECK-03,
FR-CHECK-06, FR-CHECK-07, FR-CHECK-08, FR-AI-27, FR-AI-32, NFR-03, NFR-11. Design: design-specs/Edit.md, Source.md, Problems board.
