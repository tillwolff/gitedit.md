# D-27: The draw.io editor as built (first version)

Status: Accepted; Save, Discard and the close question are superseded by D-36 (the editor writes the file as the user edits); the pin moved to v32.6.1 with D-43 · Date: 2026-10-08 · Refines: D-17 (IMPLEMENTATION 3.9)

## Context

D-17 and IMPLEMENTATION 3.9 describe the draw.io integration in full: a pinned, pruned webapp in a cross-origin
iframe, our own `DrawioHost`/`DrawioClient`, a warm editor instance plus a render instance, a `DrawioNormalizer`,
drafts, conflict handling and a full-window overlay. The first version had to deliver the core workflow: in a page's
Edit view, click an embedded diagram to edit it in an almost full-window popup, and save or discard the diagram file
independently of the page (FR-DIO-01, 02, 03, 04, 05, 08). A few points of the plan were simplified or changed on the
way; they are recorded here.

## Decision

- **New package `@gitedit/drawio`** (as IMPLEMENTATION 2.4 planned): DOM-free formats, normalizer and protocol;
  `./dom` with `DrawioClient`; `scripts/webapp.mjs` for the webapp. Pinned to **v31.5.3**.
- **The webapp is fetched by a script, not vendored in git.** A sparse, blob-filtered `git` fetch of the pinned
  commit (`src/main/webapp` only), pruned per 3.9, checked against one aggregate SHA-256 manifest and a 62 MB budget
  (measured: 58.4 MB, 2,792 files), installed into `packages/drawio/vendor/` (git-ignored). The desktop build copies
  it to `dist/drawio`, so it ships inside `app.asar`. The first build needs `git` and network.
- **One cold editor instance per open.** No warm instance (the render instance came later, see below): opening takes
  the 2–3 s cold boot with a "Starting the diagram editor…" state. The SVG/PNG is exported from the editor instance
  itself and shows the export page (see "Export page" below), not the page open at save time.
- **The overlay is an almost full-window modal (24 px margin), not the whole window**, with a 52 px header: file name
  and path, "Unsaved changes", **Close** (or **Discard** while dirty) and **Save**. Closing with unsaved changes asks
  "Save / Discard / Cancel". Ctrl/Cmd+S and Ctrl/Cmd+W come through draw.io's `passThroughKeys`; while the overlay is
  open, global shortcuts behind it are swallowed. The overlay is part of the URL (`overlay=diagram&o.path=…`).
- **Diagram saves are independent of the page.** A save writes only the diagram file through the normalizer in the
  workspace worker (`saveBytes`, `expectOid`, echo-suppressed). The page keeps its own unsaved state and undo history.
- **New diagrams are created on their first Save**, not when the slash item is chosen: the editor opens on an empty
  diagram, and the first Save stores `diagram.drawio.png` (the configured `diagrams.defaultFormat`, see below) per
  the asset strategy (an `insertAsset` edit) and inserts `![Diagram](…)` at the caret. Closing before that leaves the
  page and the repository untouched.
- **Refreshing the page image uses a cache-busting token.** `gitedit-asset://` URLs accept exactly `?v=<token>`
  (the saved blob's oid prefix); the Edit view re-resolves image URLs (`EditorController.refreshImages`) and Read mode
  re-points `img[data-asset-path]`. Read mode also opens the editor on a click.
- **Normalizer scope:** no-op saves, volatile `mxfile`/`mxGraphModel` attributes, verbatim splicing of unchanged
  pages, stable `ge-svg-…` id, the baseline's prolog, PNG `tEXt` rewrite with the blank-image guard, `.drawio` line
  endings/BOM/final newline. Changed pages are written uncompressed, unless the page was compressed (or the file's
  pages all were, for a new page): then compressed again (Q-37, built 2026-12-07).
- **`.drawio.png` is the default format for new diagrams** (`diagrams.defaultFormat`, FR-DIO-03; changed from
  `.drawio.svg` on request). A PNG renders identically on GitHub, in other Markdown viewers and in tools that do not
  handle SVG fonts or `foreignObject` text; `.drawio.svg` stays fully supported and selectable in `.gitedit/config.yml`.
- **PNG scale 1, no `pHYs` (HiDPI).** draw.io's embed `xmlpng` export takes `scale` and writes no `pHYs` chunk (only its
  export dialog writes one, as "DPI"). Browsers size a PNG by its pixels and ignore `pHYs` (checked in Chromium:
  a 2× export with `pHYs` 144 or 192 dpi still has `naturalWidth` = its pixel width), and GitHub renders images at
  that size. A 2× export would therefore show twice as large as the same diagram as SVG, in GitHub and in GitEdit,
  and quadruple the file. So `.drawio.png` is exported at scale 1 (`DRAWIO_PNG_SCALE`): one pixel per diagram unit,
  border 0, the same size as the SVG. The trade-off is softness on HiDPI screens; repositories that care choose
  `.drawio.svg`. The export does not depend on the device pixel ratio (verified at 1× and 2×). draw.io itself caps
  the canvas at 64 MP by reducing the scale. Measured (real exports): one 10×10 dot 12×12 px, 1.4 KB; 20 boxes in a
  row 2992×62, 17 KB; 30 in a column 122×2992, 48 KB; 300 labelled boxes 3992×2992, 437 KB (of which 112 KB XML).
- **Blank-image guard per page.** draw.io answers a failed rasterization with a 1×1 PNG, but an empty page also
  exports as 1×1; the normalizer rejects a ≤1×1 image only when the page the image shows has a vertex or edge.
- **Export page (FR-DIO-07).** The image shows `diagrams.exportPage` (default 0, the first page) whichever page is
  open when saving; the user setting "Diagram images show: The page open when saving" (`diagramImagePage:
  'current'`) switches to the open page. draw.io's embed `export` action selects the page for `xmlpng` only:
  `pageId`, else the first page unless `currentPage` is true, rendered in a temporary graph so the user's page and
  undo history do not change (`EditorUi` message handler). `xmlsvg` always exports the open page. Our shim
  (`webapp/gitedit/shim.js`) gives `xmlsvg` the same two fields: it wraps `EditorUi.getEmbeddedSvg` for that one
  request and draws the requested page in a temporary graph, exactly as draw.io's own `getFileData` does when it
  saves a `.svg` file while another page is open. Every export request names its page explicitly
  (`drawioSvgExportRequest` / `drawioPngExportRequest`). If a draw.io bump changes those internals, the shim does
  nothing and the SVG shows the open page again; `flows-diagram.spec.ts` "multi-page" catches that. The embedded XML
  always holds every page; a no-op save writes nothing, so changing the setting re-renders an image on its next edit.
- **dev:web serves the same webapp at `/__drawio/<version>/`** from the Vite dev server (same origin, development
  only), so the mock services can edit diagrams in memory.

### Added: "New diagram" from the tree, the viewer and plain `.drawio` files (FR-DIO-01, 03, 06)

- **Diagram files are visible in the page tree** even while "Show assets" is off (`isShownInTree`), with the shapes
  icon; diagrams inside asset folders stay hidden with their folder. A click opens the **diagram viewer**
  (`#/diagram?path=…`): breadcrumb, kind line, file name and the picture, **Edit diagram** and, for a plain file,
  **Convert to .drawio.svg**. Their row menu adds "Edit diagram" (and "Convert to …").
- **"New diagram"** sits next to "New page" in the tree context menu (inside plain folders and folder pages, in the
  docs root for the home row, next to a page) and in the folder menu, wherever the editor exists. It asks for a file
  name (default `diagram`, else the next free `diagram-2`, …; the extension is `diagrams.defaultFormat` unless the name
  carries a diagram extension) and refuses taken names. Like the slash menu, **the file is created on the first
  Save** (`createFile` edit, undoable, never an overwrite: a name taken meanwhile fails the save); the editor then
  edits that file and the viewer of the new file becomes the screen behind it.
- **The render instance exists now**: `DrawioRenderer` in `@gitedit/drawio/dom`, a hidden `DrawioClient` in an
  offscreen, inert container on the same `gitedit-drawio://` origin and CSP (no network). Lazy, disposed after 60 s
  idle, recycled after 50 loads or any failure, one request at a time, results cached by content hash. It renders the
  first page, light theme. The services wrap it (`diagrams.renderSvg`, `diagrams.preview`/`previews`) so later
  features (draft previews, FR-DIO-10) reuse it.
- **Plain `.drawio` images in pages render in-app**: Read mode re-points `img[data-asset-path$=".drawio"]` to the
  rendered picture (a `data:image/svg+xml` URL, so no HTML sink is involved) with a hint tooltip; the WYSIWYG editor
  gets the same URL through `EditorHost.assetUrl` and refreshes the image when the preview is ready. A page notice
  says GitHub cannot show them and offers **Convert to .drawio.svg** (`.drawio.png` when that is the configured
  default).
- **Converting replaces the file**: one `convertDiagram` WorkspaceEdit renames `x.drawio` to `x.drawio.svg` (git-mv
  semantics, so history follows), rewrites it with draw.io's `xmlsvg` export (the XML stays embedded, nothing is lost)
  and updates every link through the rename link-rewrite pass. Keeping the old file was rejected: two copies of one
  diagram drift apart, and every page would still have to choose one. It applies in one click without a preview; the
  toast's **Undo** restores the `.drawio` file and the links.
- Without draw.io (`editorBase` is `null`, or no webapp in dev:web) plain files show "cannot be shown here" instead
  of a picture and "New diagram" / "Convert" are not offered.

## Consequences

- Diagrams can be edited, created (slash menu or tree) and saved on desktop with no network access; the CSP of
  `gitedit-drawio://` is what enforces FR-DIO-08, also for the hidden render instance. `apps/e2e/tests/electron/flows-diagram.spec.ts` covers the flow on the built app.
- Opening is slower than the plan's 45–65 ms until the warm instance lands (a TODO in `packages/drawio/README.md`).
  Solved since by D-30 (warm instance kept between opens, start-up preload).
- Unsaved diagram changes were lost if the window closed, and external changes while the editor was open surfaced only
  as `CONFLICT` on save. Both are solved since by D-28 ("The diagram side"): recovery drafts of the editor's XML, the
  diagram items of "Recover unsaved changes", and "This diagram changed on disk" with before/after pictures.
- The SVG export page relies on two draw.io internals (`EditorUi.getEmbeddedSvg`, the page/temporary-graph API) that
  the PNG path and draw.io's own `.svg` saving use too; the e2e "multi-page" test guards it across bumps.
- Bumping draw.io means editing `drawio.json` and running `pnpm --filter @gitedit/drawio run fetch --update-manifest`.
