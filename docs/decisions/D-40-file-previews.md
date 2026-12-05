# D-40: Read-only previews of every common file, and both versions in diffs and merges

Status: Accepted · Date: 2026-10-19 · Refines: FR-ASSET-10, FR-DIFF-03, FR-DIFF-09, FR-GIT-07, FR-MD-07, FR-TREE-11 ·
Adds: FR-ASSET-12, FR-ASSET-13, FR-ASSET-14

## Context

Documentation repositories hold more than Markdown: signed PDFs, Word and Excel files handed over by other teams,
slides, CSV exports, screenshots, configuration and code. FR-ASSET-10 inserts such files as links, but GitEdit.md could
not show them: a link to an asset revealed it in the file manager, a click on an asset in the page tree did nothing,
a diff of a binary file showed two `<img>` elements (broken for anything but images), and a whole-file merge choice
showed only "Changed on main". The product owner asked for "a read only view for all kind of common file types, such as
pdf, word, excel, images, csv, code files", opened "as its own page", and for the diff and merge views to "compare both
versions".

Follow-ups from the product owner: Word and PowerPoint files should look like they do in Word and PowerPoint (a first
version re-typeset them into PDFs, which did not look like the originals and was dropped), large files need a loading
state with progress, and a file shown once should show again at once while the app runs and the file has not changed.
Only well-known, trustworthy libraries are allowed.

Constraints: the renderer's CSP allows no plugins and frames only the sandbox schemes (`object-src 'none'`), so
Chromium's PDF viewer is out; Trusted Types are enforced, so HTML reaches the DOM only through the `gitedit-html`
policy; domain work runs in workers (IMPLEMENTATION 2.3); new dependencies must be common and well maintained.

## Decision

**A File screen** (`#/file?path=…&rev=…`) shows any file that is not a page or a diagram, read-only: breadcrumb,
"Compare with previous version" (a compare scoped to the file), Reveal in file manager; the kind line (`PDF document ·
3.2 MB`), the file name and the viewer for its kind. It opens from the page tree (with "Show assets"; the tree menu also
has Open and Compare with previous version), from links in Read mode (diagrams still open the diagram viewer), and at a
version (`rev`). Editing stays in the app the file was made with; GitEdit.md does not open repository files in other
programs (only the checks files, through main, as before).

**`@gitedit/preview`** (new, DOM-free root, `./dom` for pdf.js, `./viewer` for the viewer frame's protocol,
`src/viewer/` the frame's page) decides what a file is shown as, by its name (`fileTypeOf`; unknown names whose bytes
are text show as text), and converts what the renderer cannot show by itself:

| Kind | Shown as | How |
| --- | --- | --- |
| Images (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, SVG), video (MP4, WebM, Ogg, MOV), audio (MP3, M4A, Ogg, WAV, FLAC) | the file itself | `<img>`, `<video>`, `<audio>` from `gitedit-asset://` |
| PDF | every page on a canvas, drawn as it scrolls into view, zoom | **pdf.js** (`pdfjs-dist`, Mozilla) in its own worker; canvas layer only (no text layer, annotations, forms or PDF scripts); no `eval`, no HTML |
| Word (`.docx`) | Word's pages with its styles, fonts, numbering, tables, headers and footers, pictures; page breaks where Word put them; zoom | **docx-preview** (docxjs) in the viewer frame (below) |
| PowerPoint (`.pptx`) | the slides as PowerPoint draws them: themes, masters, shapes, fills, tables, charts, SmartArt, pictures; zoom | **pptx-renderer** (`@aiden0z/pptx-renderer`) in the viewer frame (below) |
| Excel (`.xlsx`), CSV, TSV | sheets as tables with tabs, row numbers, column letters (CSV: its first row as the header) | own readers: **fflate** unzips, small scanners read sheets, shared strings, number formats (dates, percentages, decimals) and merged cells; RFC 4180 CSV with delimiter detection |
| Code and text | highlighted (Shiki, the pages' highlighter) with line numbers | the markdown worker |
| Anything else (ZIP, `.doc`, `.xls`, fonts, programs) | the kind, the size, "GitEdit has no preview for this kind of file." | — |

When the viewer frame cannot show a Word or PowerPoint file (it fails, or the shell has none), the File screen says why
and shows a **simple view**: Word as headings, paragraphs, lists, tables, links, footnotes and pictures (**mammoth** in
the markdown worker, then the GitHub sanitize schema; pictures only as `data:image/…`), slides as each slide's title,
text by outline level and speaker notes (own reader over fflate).

Converted previews are capped (2,000 rows × 200 columns per sheet, 20,000 lines of code, 32 MB Office files that unpack
to at most 160 MB, also in the viewer frame) and say what they leave out. Media are never read by the services: the
renderer loads them from their URL (only a working-tree file's size is asked for).

**The viewer frame** (`gitedit-render://office/index.html` on the desktop, built with `viewerViteConfig` into
`dist/office-viewer`; dev:web serves it same-origin under `/__office/`, `?office-viewer=0` turns it off). Both libraries
build the document as DOM and clear containers with `innerHTML`, so they cannot run under the renderer's Trusted Types
and do not run in the app's document at all:

- A cross-origin frame (`sandbox="allow-scripts allow-same-origin"`, no preload, no IPC) with its own CSP
  (`buildOfficeViewerCsp`: `default-src 'none'`, `script-src 'self'`, `connect-src 'none'`, `img-src` and `font-src`
  `'self' data: blob:`, `worker-src 'none'`, `frame-src 'none'`, `frame-ancestors` the app origins), behind the same
  network filter as the Mermaid sandbox. A document's fonts, styles and layout stay inside the frame.
- The app talks to it like to the Mermaid sandbox: one `postMessage` to its exact origin hands over a MessageChannel
  port; requests (`show`, `zoom`, `scroll`, `hide`) and events (`progress`, `shown`, `missing`, `failed`, `link`,
  `scrolled`) are validated on both sides (`isViewerRequest`, `isViewerEvent`). The frame accepts the port only from the
  app origins it was built for.
- Hardening on top of the CSP: docx-preview gets no alt chunks (HTML embedded in the document), pictures and fonts as
  `data:` URLs, and is called through `parseAsync` / `renderDocument`; pptx-renderer blocks external media, has no
  pdf.js and gets its recommended zip limits; both get the package size check first (`checkPackageSize`). Every link
  and `window.open` in the frame is posted to the app, which opens it only through `isAllowedExternalUrl()`.
- **Kept while the app runs.** The app keeps a small pool of frames (`files/office/host.ts`) and moves a frame into the
  view with `Element.moveBefore()`, so its document survives; each frame keeps what it rendered (at most 8 documents and
  256 MB of their files) under the file's **content key**, its git blob id (computed for working-tree files). An
  unchanged file shows again without reading or rendering it, a changed file has another key. A frame asks for the
  bytes (`missing`) only when it does not have the document.
- **Progress.** The view waits 150 ms (a kept document shows at once), then says what the frame does (starting,
  reading, rendering) and, for presentations, shows a progress bar over the first slides; the rest are drawn as they
  scroll into view (windowed list). docx-preview reports no progress, so Word shows the stage only.

**`files` in AppServices**: `files.preview({ path, rev })` (one version) and `files.compare(old, new)` (two versions;
for tables also the rows aligned by a sequence diff, changed cells, added and removed rows and sheets). Real: the
working tree through the host's file system, revisions as git blobs, the bytes transferred to the markdown worker;
Word and PowerPoint files come back as their bytes and content key for the viewer frame (`files.viewerUrl`), or as the
simple view with `{ simple: true }`. Mock: sample files of every kind (dev:web `?files=1`), converted in-thread.

**Diffs**: a `PageDiffView` of a file that is not a page and not code or text carries both versions (`file`). The diff
panel's views become **Preview** (both versions side by side, scrolled together, Word and PowerPoint in two viewer
frames; tables aligned row by row with the diff colours) and **Text** (the source diff of the file's text: CSV and SVG
as they are; Word one paragraph per line; Excel sheets as tab-separated rows; slides as title, bullets and notes; off
for PDFs, images and media, which never compare as text even when their bytes are text). Layout, whitespace and the
change counter belong to Text.

**Merge**: each side of a whole-file conflict shows its version in the viewer for its kind before the user keeps one.

**CSP**: `media-src 'self' blob: gitedit-asset:` (repository video and audio; never other websites). Nothing else
changes in the renderer's policy: pdf.js's worker is a bundled script (`worker-src 'self'`) created through
`trustedWorkerUrl`, and it fetches nothing (the renderer hands it the bytes); the viewer frame is another host of the
`gitedit-render:` scheme, which `frame-src` already allows.

## Considered

Two research passes (one for Word, one for PowerPoint) compared the candidates by licence, use, maintenance, what they
render and what their code does under our CSP:

- **Word.** docx-preview (Apache-2.0, by far the most used, maintained) renders Word's styles faithfully but does not
  paginate by itself. The problems found in its code (alt chunks as `srcdoc` HTML, raw link targets, CSS built from
  document values, `innerHTML` clearing, `blob:` fonts) are each closed by the frame and the options above.
  `@docx-editor.dev` (Apache-2.0) lays out real pages with Word's metrics, but its releases started in 2026 with one
  main maintainer, and it adds about 3 MB of code and 8.5 MB of fonts; it is the candidate to revisit if pagination
  matters more than maturity. SuperDoc and ONLYOFFICE are AGPL; LibreOffice and ZetaOffice in WebAssembly need tens of
  MB and cross-origin isolation; Word automation needs Office on Windows.
- **PowerPoint.** pptx-renderer (Apache-2.0, released every month or two, compared slide by slide against PowerPoint's
  own exports) renders the most: themes, masters, charts, SmartArt, equations, embedded fonts, with lazy slides, an
  `AbortSignal` and an option to block external media. `@office-kit/pptx` calls itself experimental, pptx-preview is
  closed source and puts text into `innerHTML` unescaped, PPTXjs is abandoned, LibreOffice in WebAssembly is over
  250 MB.
- **Re-typesetting into a PDF** (the first version: mammoth's output or the slide text laid out again with pdfmake,
  then pdf.js) was dropped: the result did not look like the original.
- **LibreOffice installed on the computer**, converting to PDF for pdf.js, would give the best free fidelity for both,
  but converting untrusted files with it is an attack surface (CVE-2024-12425 and CVE-2024-12426 read local files when
  a document loads) and it is not always installed. It stays a possible opt-in later.

## Consequences

- Every common file in a docs repository can be read, and its changes reviewed, without leaving the app or trusting
  another program with a repository file.
- New dependencies: `pdfjs-dist` 6.4 (renderer chunk loaded with the first PDF, ~1.3 MB with its worker), `mammoth`
  1.13 (markdown worker chunk for the simple view and the Text diff of Word files), `fflate` 0.8 and `diff` 9 (already
  used by `@gitedit/diff`), and in the viewer frame only `docx-preview` 0.4.1 (with JSZip) and `@aiden0z/pptx-renderer`
  1.4.0 (with ECharts 6, zrender and JSZip; ~1.5 MB, loaded when the first Word or PowerPoint file opens). Both are
  pinned to exact versions: pptx-renderer is young and has one main maintainer, docx-preview is 0.x.
- pptx-renderer bundles the MPL-2.0 `mtx-decompressor` unmodified (embedded fonts) and preset shapes derived from
  ECMA-376. Help / About credits the viewers and names the source of the MPL code; the desktop build ships every
  licence and notice of the viewer libraries in `dist/licenses`. pdf.js's optional Node canvas (`@napi-rs/canvas`,
  native binaries) is not installed (`ignoredOptionalDependencies`).
- Word and PowerPoint look like the originals where their fonts are on the computer; fonts it does not have are
  replaced (no metric-compatible stand-ins such as Carlito or Liberation are bundled yet), so line and page breaks can
  differ. docx-preview breaks pages only where Word recorded them; pptx-renderer shows no speaker notes (the Text diff
  and the simple view have them).
- Not done yet (in `packages/preview/README.md`): pdf.js's CMaps, standard fonts and wasm decoders are not bundled, so
  PDFs that rely on non-embedded CJK fonts or JPEG 2000 images may draw wrong; no text layer (no text selection or
  search in PDFs); old binary Office formats (`.doc`, `.xls`, `.ppt`) and OpenDocument files have no preview; a text
  compare of PDFs (pdf.js text extraction), pairing changed slides one by one and a rendered diff of Word documents are
  possible later. The web shell (deferred) will serve the viewer frame from the sandbox domain, like the Mermaid
  sandbox.
- Text files keep the source diff only; Markdown keeps its rendered diff. `fileTypeOf` is the one place that decides
  what a name is shown as; the tree, the lists and the views agree through it.
