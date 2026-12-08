# @gitedit/preview

Read-only previews of the files of a repository that are not pages (FR-ASSET-12..14, D-40): what a file is shown as,
the converted previews of tables, code and text, PDF pages through pdf.js (with their text, to select and find), Word and PowerPoint files through a
sandboxed viewer frame, the text a file is compared by, and two versions of a table lined up row by row. The File
screen, the diff's Preview view and the merge choice of `@gitedit/app` use it. **Status: implemented** (every kind in
D-40's table, the viewer frame, the table compare).

## Entry points

| Entry | Realm | What it holds |
| --- | --- | --- |
| `.` | markdown worker (DOM-free) | `fileTypeOf` / `sniffKind` (what a name is shown as), `buildFilePreview` (tables, code, text, the simple views of Word and PowerPoint), `fileText` / `sheetsText` / `slidesText` (the Text diff), `compareTables`, the readers (`parseDelimited`, `readXlsx`, `readPptx`, `docxToHtml`, `docxToText`), `checkPackageSize`, `PREVIEW_LIMITS`, PDF text search (`pdfPageText`, `findInText`, `findInPage`, `runAt`), the types |
| `./dom` | renderer main thread | `openPdf` (pdf.js document, pages drawn on a canvas in pdf.js's own worker, `PDF_WORKER_URL` for the `gitedit-worker` policy; each page's text for search and pdf.js's text layer over the canvas, `PdfTextLayer`) |
| `./viewer` | renderer and the frame | the viewer frame's protocol: `ViewerRequest`, `ViewerEvent`, `isViewerRequest` / `isViewerEvent`, `OFFICE_VIEWER_CONNECT`, `OFFICE_VIEWER_VERSION` |
| `src/viewer/` | `gitedit-render://office/` iframe | the frame's page: `startOfficeViewer` (docx-preview, pptx-renderer, the kept documents, zoom, scroll, links) |
| `./vite.viewer.config` | build (Node) | `viewerViteConfig({ outDir, appOrigins, mode })` for the frame's page (desktop `dist/office-viewer`; dev:web serves it under `/__office/`) |
| `./testing` | tests | `sampleXlsx`, `sampleDocx`, `samplePptx`, `samplePng`, `samplePdf`: small valid files built in memory |

## How Word and PowerPoint files are shown

```text
app (FileView / FileCompare)                      viewer frame (gitedit-render://office/, own CSP, no network)
  files.preview() -> { kind: 'office', format, data, key = git blob id }
  officeViewerHost(files.viewerUrl).acquire(slot, key)  ── one MessageChannel, exact origin ──>  startOfficeViewer
     show { key, data | null }  ───────────────────────────────────────────────────────────────>  kept[key]? show it
                                <── progress / shown { pages } / missing (send the bytes) / failed
     zoom, scroll, hide         ───────────────────────────────────────────────────────────────>  docx-preview / pptx-renderer
                                <── link (the app opens it only through isAllowedExternalUrl), scrolled
```

- Word: **docx-preview** 0.4.1 through `parseAsync` + `renderDocument`, no alt chunks, pictures and fonts as `data:`
  URLs, page breaks where Word recorded them. PowerPoint: **pptx-renderer** 1.4.0, windowed list (the first 4 slides
  before it shows, the rest as they scroll into view), external media blocked, no pdf.js, recommended zip limits.
  Both pinned to exact versions; `OFFICE_VIEWER_VERSION` names them.
- The frame keeps what it rendered (at most 8 documents, 256 MB of their files) under the content key while it lives;
  the app moves frames with `moveBefore()` so they live while the app runs.
- When the frame fails or the shell has none, the app asks for the simple view (`files.preview(…, { simple: true })`,
  which runs `buildFilePreview` in the markdown worker): Word through **mammoth** and the GitHub sanitize schema,
  slides as their text.

## Layering

- Root entry and `./viewer`: DOM-free and Node-free (the domain rules in `.oxlintrc.json`). Depends on
  `@gitedit/render` (Shiki highlighting, the sanitize schema), `@gitedit/text`, `@gitedit/platform`, `fflate`,
  `mammoth`, `diff`, `hast-util-*`.
- `./dom` and `src/viewer/` use the DOM; `src/viewer/` runs only inside the frame and is never imported by the app.
- Reading files (working tree, revisions) is the app's services' job; this package converts bytes it is given.

## Requirements

FR-ASSET-12 (every file read-only, by kind), FR-ASSET-13 (progress, kept while the app runs), FR-ASSET-14 (both
versions side by side, tables row by row, the Text diff of files with text). Decision: D-40.

## TODO

- [x] File types by name and sniffing, CSV/TSV, Excel, PowerPoint text, Word (mammoth), code and text with Shiki
- [x] Tables, code and text files named so that are not UTF-8 (nor UTF-16 with a BOM) and hold no NUL are read as
      Windows-1252 (Excel's "CSV (Comma delimited)" on Western European Windows), with `charset` set so the view says
      so; pages and diagrams stay UTF-8 only
- [ ] Other code pages than Windows-1252 (Central European, Cyrillic, Shift-JIS)
- [x] PDF pages through pdf.js in its own worker, under the production CSP
- [x] The Word and PowerPoint viewer frame (docx-preview, pptx-renderer), kept documents, progress, links, zoom, scroll
- [x] The table compare (rows aligned with jsdiff, changed cells, added and removed sheets)
- [ ] Bundle pdf.js's CMaps, standard fonts and wasm decoders (non-embedded CJK fonts, JPEG 2000 images)
- [x] A text layer for PDFs (selection, copy) and find in the File screen's PDF view (F37): case-insensitive, any
      whitespace matches any other, soft hyphens skipped; matches highlighted with the CSS Custom Highlight API
- [ ] Metric-compatible fonts for Word and PowerPoint (Carlito, Caladea, Liberation) so line and page breaks match
- [ ] Old binary Office formats (`.doc`, `.xls`, `.ppt`) and OpenDocument files
- [ ] Changed slides paired one by one; a rendered diff of Word documents; a text compare of PDFs
- [ ] Serve the viewer frame from the sandbox domain for the web shell

## Tests

`test/readers.test.ts` (kinds, CSV, Excel, PowerPoint, Word, previews, the table compare), `test/viewer.test.ts` (the
frame's messages), `test/pdfText.test.ts` (a PDF page's text, matches and their runs). The PDF text layer and find run in
Chromium in `apps/e2e/tests/web/files.spec.ts` and under the production CSP in `apps/e2e/tests/electron/flows-files.spec.ts`. The frame itself is tested in `@gitedit/app` (`src/files/office/OfficeView.test.tsx`, with a fake
pool), `apps/e2e/tests/web/files.spec.ts` (docx-preview and pptx-renderer in Chromium, a kept document shown again)
and `apps/e2e/tests/electron/flows-files.spec.ts` (the built frame on `gitedit-render://office/`, no network).
