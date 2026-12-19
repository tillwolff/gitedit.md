# @gitedit/drawio

draw.io diagrams for GitEdit.md (D-17, D-27, IMPLEMENTATION 3.9): everything that is not UI, plus the iframe client
and the bundled webapp.

## Responsibilities

| Entry | What | Runs in |
| --- | --- | --- |
| `@gitedit/drawio` | Diagram formats (`diagramFormatOf`), the `mxfile` XML in `.drawio` / `.drawio.svg` (`content`) / `.drawio.png` (`tEXt`/`zTXt`/`iTXt`), the canonical form that decides whether a change is written (`canonicalDiagramXml`), the `DrawioNormalizer` (`normalizeDiagramSave`), PNG chunks, a small XML reader/printer, the JSON embed protocol (`drawioEditorUrl`, `drawioConfig`, `parseDrawioMessage`, `drawioSvgExportRequest` / `drawioPngExportRequest`), pages and the export page (`diagramPages`, `imageExportPage`) | workspace worker, Node, renderer |
| `@gitedit/drawio/dom` | `DrawioClient`: one draw.io instance in a sandboxed cross-origin iframe (source + origin + schema checks, explicit target origin, one request in flight, timeouts). `DrawioEditorPool`: the warm editor instance (kept between opens in an offscreen parking host, `warmUp` before the first open). `DrawioRenderer`: the hidden render instance (offscreen `DrawioClient` that never takes focus, lazy, idle disposal, recycling, queue, content-hash cache) turning XML into SVG/PNG of the first page; `svgDataUrl`, `contentKey` | renderer main thread |
| `@gitedit/drawio` (AI, D-34, D-43) | `ai.ts`: page models of an `mxfile` (`diagramModelPages`, `replaceDiagramPage`, `mxfileOf`), the pages of an AI's input and the one a change is for (`modelPagesFromInput`, `pageForTarget`, `hasDiagramXml`), XML checks and repair (`checkModelXml`, `repairDiagramXml` and `leakedArguments`, ports of drawio-mcp's `repair-xml.js`), cell operations (`applyCellOperations`), `diffModelCells` and `modelCellIndex` (canonical form), the version token (`diagramVersion`); `mermaid.ts`: `mermaidDiagramType`, `isMermaidSource`, `isFlowchartSource`, `mermaidLayout`, `selectsElkLayout` and `withElkLayout` (ports of drawio-mcp's `mermaid-elk.js`, reading the config as draw.io 32.6.1's Mermaid converter does); `shapes.ts`: shape search over the bundled palettes (`searchShapeIndex`, library weights, soundex); `protocol.ts`: the AI message channel (`DrawioAiMessage`, `parseDrawioAiMessage`) and the embed `layout` event | renderer, workers |
| `@gitedit/drawio/webapp` | `scripts/webapp.mjs`: the pin (`drawio.json`), `ensureWebapp()` (sparse clone of the pinned commit, prune, manifest + size budget, install into `vendor/<version>/`; an installed folder is re-hashed against the manifest on every call and fetched again when it differs or holds a symlink), our entry page and shim (`webapp/`) | build and dev scripts (Node) |
| `scripts/ai-references.mjs` | `pnpm --filter @gitedit/drawio run update-ai-references [<commit>]` (D-43): drawio-mcp's references and XML rules at a commit (default: its main branch) into `webapp/gitedit/ai/` with our edits and a provenance line, the pin `drawio-mcp.json` (commit, SHA-256), and `packages/ai/src/tools/drawioEssentials.ts` | maintainers (Node, git) |

**Not here:** the overlay UI (`packages/app/src/overlays/DiagramEditor.tsx`), file I/O (`WorkspaceWorkerApi.diagram*`
in `packages/app`), the `gitedit-drawio://` protocol handler and CSP (`packages/platform-electron`).

## The webapp

- Pinned to **jgraph/drawio v32.6.1** (Apache-2.0; from v31.5.3 on 2026-10-28, D-43), commit and manifest in `drawio.json`. The webapp is never
  committed: `pnpm --filter @gitedit/drawio run fetch` (and every desktop `build` / `dev`) fetches it once into
  `vendor/<version>/` (git-ignored, ~57 MB, 2,714 files). It needs `git` and network on the first run only.
- After a pin update: `pnpm --filter @gitedit/e2e exec playwright test --project=web drawio` (the contract tests; a new
  entry in their `UPSTREAM_GAPS` is a file the pruning lost or a library draw.io broke) and, with a key, `--project=live-ai`
  (the diagram AI flows against a real model). The pinned draw.io's own libraries name four `azure2` icons with another
  letter case than their files (they show only where file names ignore case), and one `mscae` style misses its `;`.
- Pruned per IMPLEMENTATION 3.9 (`PRUNE` in `scripts/webapp.mjs`). A manifest mismatch or a result over the size
  budget fails the build; after a deliberate bump run `pnpm --filter @gitedit/drawio run fetch --update-manifest` (`run`
  is required: `pnpm fetch` is a built-in pnpm command).
- The clone is the commit's blobs byte for byte on every machine (`checkoutCommit` in `scripts/webapp.mjs`): every git
  call forces `core.autocrlf=false` / `core.eol=lf`, and the cache's `.git/info/attributes` (`* -text -filter -ident
  -working-tree-encoding`) wins over the user's attributes, so the manifest is the same on Windows, macOS and Linux.
  (It was once recorded from a CRLF checkout made with `core.autocrlf=true`, which failed everywhere else; the webapp
  now ships with the upstream LF line endings.) A cache from before is written again from its local objects.
- Before pruning, `git status` in the clone must be clean (a damaged cache is restored once with `checkout -f`).
  `git checkout` can exit 0 with files unwritten (seen for the longest paths in a deep worktree on Windows), so such a
  fetch fails with the missing files named instead of pruning a partial tree, and a manifest is never recorded from one.
- `webapp/gitedit/ai.js` (FR-AI-41 to FR-AI-43, D-34) gets draw.io's `EditorUi` through its plugin hook and answers
  object messages `{ gitedit: 1, id, type }` from the parent: `read` (every page as shown, selection), `patch`
  (`diffCells` + `patchPage` in one model update: one undo step, the changed cells selected), `convert` (Mermaid with
  `parseMermaidDiagram`, CSV with `importCsv`), `prepare` (a page the AI wrote, made ready as drawio-mcp's servers make
  theirs, D-43: draw.io's `Graph.normalizeModel` for a new page, or the same rules on the cells an edit adds or changes
  (`normalizeCells`), then ports of drawio-mcp's `addLabelPerimeters` and `fitEdgeLabels` on those cells; on a
  temporary graph that draws nothing and runs no child layouts, in one model update; best effort, the page's own
  attributes kept; `live: true` leaves edge parents and containers to `patch`; `PARSE_ERROR` for XML the browser can not
  read, which draw.io would cut short), `patch` cleans up only the cells it changes the same way, on the page as it is
  then and with the styles the change sets (a container the user moved since the agent read it grows from there),
  `shapes` (the palettes' shape index),
  `reference` (with a first line naming the bundled draw.io version); it pushes `view` events (page shown, selected
  count). `webapp/gitedit/ai/` holds drawio-mcp's XML, style and Mermaid references and its XML rules
  (`xml-essentials.md`), written by `update-ai-references` (pinned commit and SHA-256 in `drawio-mcp.json`, its licence
  next to them; checked by `test/ai-references.test.ts`). draw.io's own AI stays off (`enableAi: false`).
- `webapp/gitedit.html` is our entry page (no inline scripts); `webapp/gitedit/shim.js` pins draw.io's network URL
  globals to `null`, disables `window.open`, gives the `xmlsvg` export draw.io's `pageId` / `currentPage` page
  selection (FR-DIO-07, D-27), and draws the open page at 100 % for exports that ask for it (`gitEditActualSize`, see
  "Images of writes"). Both are copied over the vendored webapp on every `ensureWebapp()`.
- Desktop serves the folder on `gitedit-drawio://app/<version>/` (the editor) and `gitedit-drawio://render/<version>/`
  (the hidden render instance, `drawioRenderBase`: another site, so its own process) with a CSP that allows only the
  folder itself, `data:` and `blob:` (FR-DIO-08); dev:web serves it at `/__drawio/<version>/` (same origin, one
  process, development only).

## libavoid (LGPL-2.1)

draw.io's orthogonal edge routing (and the AI's `routing: 'libavoid'` layout pass, D-43) uses libavoid from
Adaptagrams, LGPL-2.1, in JGraph's own pure-JS build (`js/libavoid-js/libavoid.min.js`, documented in the README next
to it). draw.io loads it from `js/extensions.min.js`, which holds that file byte for byte; the file on its own is not
loaded. JGraph does not publish the sources of its build (its embind binding and the VPSC patches), only the upstream
Adaptagrams code. `replaceLibavoid(dir, script)` puts a user's own build in place of it in both files of a copy of the
webapp, and fails unless the bundle holds the original exactly once (check after a draw.io pin update); the desktop
build calls it for `GITEDIT_LIBAVOID`. `WEBAPP_LICENCE_FILES` are the licence files the desktop build also ships as
plain files.

## Images of writes (D-36, slow-disk audit)

The diagram editor writes 1 s after draw.io's last change. Nothing of that write runs in the open editor's frame: it
writes the XML of draw.io's last `autosave` (what `getXml` would return), and the image of a `.drawio.svg` /
`.drawio.png` is rendered from that XML in the hidden render instance (`DrawioRenderer`, `cache: false`), in its own
process. An export in the editor's frame blocked draw.io for 0.1–0.7 s (300 shapes) after every pause; a `load` in a
render instance that shared its process, up to 1.8 s.

The bytes stay what the editor exported: the render instance asks for the same page (the first page, or a page by id
with its own background) and draws its open page at 100 % (`actualSize`), which is what draw.io does for a page that
is not open and what the editor exports at 100 %; draw.io rounds the image's size at the view's zoom, so without it
the render instance's image (fitted to its frame, often at 65–90 %) could be a pixel larger. `test/export.test.ts`
compares real exports of both (`test/fixtures/write-*`), recorded in Electron with `scripts/compare-write-images.mjs`
(re-run it after a draw.io pin update). The editor's own exports at another zoom than 100 % differed already.

The render instance never takes keyboard focus. In a frame, draw.io calls `window.focus()` when it starts and after
every `load`; the render instance's did so at every write (and when it started, as the editor opened), so the label
being typed, the canvas's copy and paste and every other key went to the hidden frame until the user clicked the canvas
again. Its `DrawioClient` is created with `autoFocus: false`, which configures draw.io with `noAutoFocus`
(`drawioConfig`). The editor keeps draw.io's own focus after a `load`. A frame taking focus from another frame fires
no `focusin` in the app's document, so this cannot be undone from outside (`test/client.test.ts`,
`apps/e2e/tests/{web,electron}/*diagram-focus.spec.ts`).

Export requests carry no `spin` / `spinKey`: draw.io drops such an export without an answer while any other spinner
shows (a file dropped into the editor). Requests time out after 10 s plus 1 s per 10 000 characters of the diagram
(`drawioRequestTimeoutMs`), not after 30 s for every diagram, since one lost reply holds every request behind it.

## Layering

The root entry is DOM-free and Node-free (domain package rules); `./dom` uses the DOM; `scripts/` are plain Node and
not imported by app code. Depends on `@gitedit/platform` only.

## Requirements

FR-DIO-01 (open all three formats), FR-DIO-02 (re-embed the XML, regenerate the image), FR-DIO-03/04 (new diagrams,
with the app; `.drawio.png` by default), FR-DIO-05 (with the app and editor), FR-DIO-06 (rendering plain `.drawio`, with
the app), FR-DIO-07 (the image shows the export page, not the open one), FR-DIO-08 (bundled, offline, CSP), NFR-07
(sandboxing). FR-AI-26, FR-AI-41 to FR-AI-43 (with the app; D-34).
