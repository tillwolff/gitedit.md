# @gitedit/render

The rendering pipeline: mdast -> hast -> sanitized per-block HTML with a block cache, GitHub sanitize schema,
syntax highlighting (Shiki), math (KaTeX, MathJax for what KaTeX rejects) and Mermaid in a cross-origin sandbox
iframe (D-09, D-16). Read mode, the Source split preview, rendered diffs and time travel all use it. **Status:
implemented** (pipeline, DOM commit, Mermaid host + sandbox page, diagram zoom, styles, print and export (FR-MD-13),
MathJax fallback).

## Entry points

| Entry | Realm | What it holds |
| --- | --- | --- |
| `.` | markdown worker (DOM-free) | `createPageRenderer` (render, renderFragment, clearCache, prewarm, stats), `createShikiHighlighter`, `createKatexRenderer`, `GITHUB_SANITIZE_SCHEMA`, `GFM_TAGFILTER`, `tagfilter`, Mermaid config/theme/protocol/error normalization (`mermaidConfig`, `MERMAID_VERSION`, `normalizeMermaidError`, `describeMermaid`), link/asset helpers (`defaultClassifyLink`, `gitEditAssetUrl`, `normalizeUri`), `frontMatterView`, `replaceEmoji`, git's conflict regions (`shownConflicts`, `parseAroundConflicts`, `conflictHtml`, `insideConflict`, `CONFLICT_NOTES`, `CONFLICT_LABELS`; for fixture renderers), types |
| `./dom` | renderer main thread | `commitBlocks` (keyed per-block commit, links, Copy, anchors, Mermaid figures, images from other websites), `htmlPolicy` (the one `gitedit-html` Trusted Types policy), `createMermaidHost`, `attachDiagramZoom`, `mountMermaidFigure`, `findAnchorTarget`, `purifySvg`/`purifyToFragment` (DOMPurify second pass), `RemoteImageGate` + `holdRemoteImages`/`applyRemoteImages`/`placeLoadAll`/`remoteImageKey` (click-to-load, Q-28), `buildExportDocument` + `exportCss`/`exportCssFonts` (print and export, FR-MD-13) |
| `./conflicts` | editor (DOM-free module) | git's conflict regions alone (`conflictHast`, `conflictHtml`, `regionOfText`, `CONFLICT_NOTES`, `CONFLICT_LABELS`): Edit's conflict block builds its DOM from them without the pipeline |
| `./sandbox` | `gitedit-render://mermaid/` iframe | `startMermaidSandbox` (Mermaid 11.17.2, `securityLevel: 'strict'`, DOMPurify, errors as `{ line, column, message }`) |
| `./export.css` | renderer (inlined into exports) | what an exported page adds to `styles.css`: the reading column, the folder's table of contents, paper rules (each page on a new sheet, nothing split or scrolled) |
| `./styles.css` | renderer | rendered-page styles (Main.md §2.4, Source.md §2.5 `.ge-markdown--preview`, PipelineDiagram.md), KaTeX CSS; light/dark through the `@gitedit/ui` tokens |
| `./vite.sandbox.config` | build (Node) | `sandboxViteConfig({ outDir, appOrigins })` for the sandbox page build |

## Pipeline (IMPLEMENTATION 3.5)

```text
parse (or request.parsed) -> plan: units, heading slugs, footnote numbers, link classes, asset URLs, content keys
  -> per unit not in the cache: mdast-util-to-hast (placeholders for code/math/mermaid, clobber prefix '')
     -> [hast-util-raw only if the unit has HTML; positions carried through] -> GFM tagfilter -> hast-util-sanitize
     -> trusted transforms: heading ids + permalinks, alerts, emoji, KaTeX, Shiki + label + Copy, links
        (data-link-kind/target), asset URLs (remote ones held in data-remote-src), task-list labels, relative
        data-src offsets -> HTML -> cache
  -> assemble: relative offsets made absolute, links and diagnostics rebased
```

- **Units** are top-level blocks; raw HTML that leaves elements open (`<details>` ... `</details>` across blank lines)
  groups the following blocks into one unit so it nests like on GitHub. Footnote definitions render in one
  `section.footnotes` unit at the end (GitHub order); its offsets are relative to each definition.
- **Cache key** = hash of renderer + parser version + extensions + kind + source slice + everything that influences
  the HTML (slugs, footnote numbers, referenced definitions, link classifications, asset URLs). Offsets are not in the
  key: cached HTML holds `data-src-from="@12"` markers made absolute on assembly, so moved blocks stay cached.
- **Keys** of `RenderedBlock`s are content keys (`~n` for repeated identical blocks) and stay stable across edits
  elsewhere; `commitBlocks` reuses the DOM of unchanged blocks and only shifts their offsets.
- **Sanitizing**: everything goes through `hast-util-sanitize` (GitHub schema, without `style`, `action` and
  `usemap`, which no element the schema keeps can use: `sanitize.ts`); `id`/`name` get `user-content-` exactly
  once; tag-filtered tags render as text; placeholders carry a per-render nonce, so content cannot forge trusted
  output. Blocks with raw HTML get `rawHtml: true` and a DOMPurify pass in the DOM commit.
- **Code**: Shiki 4, JavaScript regex engine, grammars loaded on first use (`shiki/langs` dynamic imports), both themes
  at once. Palette `color` (default, D-39): GitHub's colours as the `--ge-syntax-*` tokens of `@gitedit/ui/tokens.css`
  (one theme, `color: var(--ge-syntax-…)`; the editor's code blocks use the same tokens), so the HTML needs the tokens
  on the page. `mono` (the board's monochrome highlighting; colour only for `diff` blocks) and `github` (Shiki's
  `github-light` / `github-dark` as literal colours, `color: light-dark(...)` + `--shiki-light/dark`) via
  `createShikiHighlighter({ palette })`.
- **Math**: KaTeX 0.19, `trust: false`, `maxExpand: 1000`, HTML + MathML. A formula KaTeX rejects is tried with
  **MathJax 4** (`mathjax.ts`, F26; GitHub renders math with MathJax), loaded on first use only
  (`MathRenderer.renderFallback`, memoized): SVG with the glyph paths inline (`fontCache: 'none'`, sized in em like
  KaTeX) plus MathML with the TeX as annotation for screen readers (`.ge-mathjax__mathml`), on MathJax's lite DOM
  adaptor (no DOM in the worker). The font's extra glyph ranges are static dynamic imports, so they are chunks of the
  bundle and nothing else can be loaded. Safety like `trust: false`: no `html`, `action`, `require`, `autoload`,
  `setoptions` or `texhtml` package (no `\href`, `\class`, `\style`, `\require`, raw HTML), `maxMacros: 1000`, a size
  limit, and the markup is written from allow lists (known SVG/MathML elements and presentation attributes only; no
  `id`, `class`, link or event handler; styles cut to layout properties; no value with `url(`), and the picture is
  clipped half an em around its box with no pointer events, so a formula cannot draw over the page. Each formula gets
  its own TeX input (labels and `\newcommand`s do not carry over); rules are drawn in the text colour like KaTeX's;
  only MathJax's verdicts are memoized (a chunk that failed to load is tried again). Invalid TeX (both
  rejected) renders inline in the error colour with KaTeX's message and adds a `math-syntax` diagnostic with the page
  line. GitHub's delimiter rules come from
  `@gitedit/markdown`. Every formula, inline ones too, carries the `data-src` offsets of its `$...$` / `$$...$$`
  source (Read places a selection in a formula by them).
- **Links**: `RenderHooks.classifyLink(fromPage, href)` gets the rendered (`normalizeUri`) href; `#x` is always
  `anchor`. Images resolve through `RenderHooks.assetUrl(path, rev)` (desktop: `gitedit-asset://<repo>/<rev|worktree>/<path>`,
  see `gitEditAssetUrl`); plain `.drawio` images get `data-drawio` for the later viewer. Images from other websites
  (`http(s):`, protocol-relative as `https:`) keep their URL in `data-remote-src` instead of `src`, and a `<source>`
  with such a URL in its `srcset` keeps it in `data-remote-srcset` (`REMOTE_SRC_ATTR` / `REMOTE_SRCSET_ATTR`), so the
  HTML never makes a request by itself; the DOM commit decides (below). The output does not depend on the setting,
  so the block cache does not either.
- **Extensions** (FR-MD-12): `RendererExtension { name, version, fences, transform }`, built in only.
- **git's conflict markers** (FR-GIT-03, FR-GIT-07; `conflicts.ts`): with `PageRendererOptions.conflicts` (a finder:
  the app passes the checks' `scanConflicts`, with the request's `conflictMarkerSize` when known), `render` shows each
  region between the markers as one `conflict` block instead of Markdown: a `div.ge-conflict` with the note (both
  versions, how to choose: in Markdown source, then Mark resolved in Changes; for an old version, `rev` set, only what
  the lines are; a lone marker line "Git's marker lines are still here") and every line in mono, each with its own
  `data-src-from/to`, the versions in frames (`role="group"`, "First version", "Version before both changes", "Second
  version", "No lines in this version"). Text only, escaped; cached and keyed by content like any block. Not shown
  that way: a conflict whose marker lines are all in one fenced code block (an example, as the checks demote it), one
  overlapping the front matter. The rest of the page renders as before: it is parsed again with each region blanked
  (offsets kept) and its first line replaced by what ends the block open there (a thematic break; a top-level fence's
  closing fence; `-->` or a closing tag for raw HTML that needs one, a blank line for other raw HTML), so a list,
  quote, paragraph or fenced code block before a region ends there, and raw HTML left open (`<details>`) does not take
  the region in. Without a finder the markers render as Markdown, like on GitHub; `renderFragment` never looks.
  `RenderRequest.conflicted` (git reports the file as conflicted) reaches the finder as its third argument: marker lines
  of the page's length then count as git's even when their region is incomplete (a `=======` whose opening marker was
  deleted), shown as leftover marker lines with the lines after a first `=======` / `|||||||` as the version they
  start; other files render such lines as Markdown. Edit's conflict block reuses this markup and CSS: the `./conflicts`
  entry (`conflictHast`, the hast of `conflictHtml`; `regionOfText`, a region read back from its own text), the
  `.ge-conflict*` rules scoped to `.ge-markdown` and the editor's `.ge-ed-prose`.

## DOM side

```ts
import { commitBlocks, createMermaidHost } from '@gitedit/render/dom';
const mermaid = createMermaidHost({ url: 'gitedit-render://mermaid/index.html' }); // one per window, keep warm
const handle = commitBlocks(articleEl, result, { mermaid, onNavigate, onAnchor, copyText });
handle.scrollToAnchor('#deploy-steps'); // renders the target block (and everything above) first
handle.elementAtOffset(offset);         // Source split scroll sync
handle.dispose();
```

**Images from other websites** (setting "Images from other websites: Load | Click to load", Q-28, NFR-08): pass
`remoteImages: RemoteImageGate` (`{ mode, isLoaded(url), load(url | null) }`) to `commitBlocks`, and
`handle.setRemoteImages(gate)` when it changes. Without a gate images load (the default, like GitHub). Each block is
parsed inert (a `<template>`, or DOMPurify's fragment for raw HTML) and `holdRemoteImages` moves any remote `src` /
`srcset` still in it (fixture renderers, raw HTML) into the data attributes before the markup enters the document.
`applyRemoteImages` then gives allowed images their URL back (a `<picture>`'s sources first) and puts a placeholder
button in front of the others: the image icon, the alt text and "Image from cdn.example. Press to load"
(`aria-label` alt + note, hint "Press to load this image from cdn.example"); the first placeholder also offers
"Load all images on this page" when more than one image waits. A press loads the image (every image with that URL;
`gate.load(key)`), moves the focus to it and does not follow a link around it; a new gate re-applies to every block
(switching back to "Click to load" hides images again unless the gate remembers them). Built with DOM APIs only.
The gate is asked with `remoteImageKey(url)`, the URL the browser resolves (`new URL(url, baseURI).href`): every
spelling of one image is one key (`https:host/x` and `https://host/x`, `ü` and `%C3%BC`), and the editor resolves the
same way, so an image loaded in Read is loaded in Edit and the other way round. A `<picture>` source or an image's
own `srcset` loads with the pressed image only where each of its remote URLs is on the host the placeholder names
(or allowed on its own: "Load", "Load all images on this page"), so a press never contacts a host it did not name.

`commitBlocks` owns the container's children (do not let React render into it). Mermaid figures get the Main board
toolbar (Zoom out / 100% / Zoom in / Fit to width / Open full screen, hints "Press to ..."), drag to pan,
Ctrl/Cmd + wheel and pinch zoom, keyboard (+, -, 0, arrows), an in-app full-screen overlay (Escape closes), and
syntax errors inline as "Line N: message" (page line). The theme follows the container's colour scheme (OS or
`data-theme`) unless `theme` is given.

`htmlPolicy()` creates `gitedit-html` once (kept on `globalThis` for HMR); `@gitedit/app`'s `trustedHtml()` delegates
to it. DOMPurify is given this policy (`TRUSTED_TYPES_POLICY`) so it never creates its own.

## Print and export (FR-MD-13)

```ts
import { buildExportDocument, exportCss } from '@gitedit/render/dom';
const doc = await buildExportDocument({ title, pages: [{ path, title, blocks }], css: exportCss(appCss, fonts), hooks });
// doc.html: '<!DOCTYPE html>…', doc.remoteImages: whether a picture from another website stayed in it
```

One self-contained HTML file of rendered pages, with no script and nothing that loads from elsewhere: it is what the
app saves as HTML, and what the desktop prints and turns into a PDF (`apps/desktop/src/main/documents.ts`).

- Built in an inert document (`createHTMLDocument`), so nothing is requested while it is put together; blocks enter it
  as in the DOM commit (a template through `htmlPolicy()`, DOMPurify for raw HTML, `holdRemoteImages`).
- App chrome goes: heading permalinks, Copy buttons, the diagram toolbar and caption, source offsets.
- Repository pictures become `data:` URLs (`hooks.image`; unreadable ones show their alt text). A picture from another
  website stays one only where `hooks.remoteImage` says so (the app: as Read mode shows the page with the "Images from
  other websites" setting) and only over `https:`; else it becomes a link to it ("Logo (image from cdn.example)").
- Mermaid: the SVG from `hooks.mermaid` (light theme), sanitized again by `purifySvg`, in a declarative shadow root
  (`<template shadowrootmode="open">`) so its `<style>` stays inside; a diagram that fails shows its source and the
  error.
- Links: between exported pages they point at the page (`#page-2`) or the heading inside the file; anchors resolve to
  their real ids; links to pages, files and anchors outside the export keep their text without a link
  (`.ge-export-unlinked`). With more than one page, a table of contents comes first and every id is prefixed per
  page (`p2-…`).
- `<meta>` CSP: `default-src 'none'`, inline styles, `data:` images and fonts (plus the origins of the `https:`
  images that stayed, `exportCsp(origins)`).
- `exportCss(css, fonts)`: `light-dark()` resolved to the light value, `@import`s and other `url()`s dropped, the
  `@font-face` rules whose WOFF2 fonts are given embedded (KaTeX's, fetched by the app only when a page has a formula)
  and the others left out. It reads the stylesheet in one pass, without regular expressions that could backtrack.
  Geist is not embedded (it would add about 100 KB to every file): body text uses Geist where it is installed, else
  the system font.

## Mermaid sandbox: what the desktop main process must serve

1. Build: `await build(sandboxViteConfig({ outDir: resolve(root, 'dist/render-sandbox') }))` in
   `apps/desktop/scripts/build.mjs` (or `pnpm --filter @gitedit/render build:sandbox` -> `packages/render/dist/sandbox`).
   Output: `index.html` (one external module script, no inline script), `assets/*.js` (Mermaid + lazy diagram chunks,
   about 3.6 MB), `assets/*.woff2` + `assets/*.css` (Geist, resolved from `@gitedit/ui`'s dependency at build time).
2. Serve the folder on `gitedit-render://mermaid/`: `handleRenderProtocol(ses, { sandboxDir, appOrigins })` from
   `@gitedit/platform-electron/main` already does it (CSP `buildRenderSandboxCsp`: `script-src 'self'`,
   `connect-src 'none'`, `frame-ancestors` = app origins). Entry: `SANDBOX_ENTRY` = `index.html`.
3. The sandbox accepts a connection only from `SANDBOX_APP_ORIGINS` (`app://gitedit`, the dev server on 5318; pass
   `appOrigins` to the build to change it). The renderer CSP needs `frame-src gitedit-render:` (already there).
4. Mermaid never runs in the app realm; the host re-sanitizes the SVG (DOMPurify, GitHub's viewscreen allow list)
   and inserts it into a shadow root.
5. Nothing in the SVG loads a remote resource (NFR-08, also with "Click to load"; `dom/svg-urls.ts`, as DOMPurify
   hooks in the sandbox and again in `purifySvg`): CSS `url()`s other than `#fragment` references become `none`,
   `@import` and `image-set()` go (decided on the CSS with escapes decoded; CSS that still fetches is dropped whole),
   and resource attributes (`href`, `xlink:href`, `src`, …) of anything but a link keep only `#fragment` references.
   `themeCSS`, `fontFamily` and `altFontFamily` are `secure` keys, so a page's `%%{init}%%` or front matter cannot
   replace the app's CSS.

## Layering

- Root entry: DOM-free (markdown worker). Depends on `@gitedit/markdown`, `@gitedit/text`, `@gitedit/platform`,
  unified/hast packages, `shiki`, `katex`, `@mathjax/src` and `@mathjax/mathjax-newcm-font` (lazy chunk), `gemoji`,
  `github-slugger`.
- `./dom` uses the DOM, `dompurify` and `@panzoom/panzoom` (imported from its ES build path and typed by a cast: its `main` is UMD under
  `"type": "module"`); no `react`.
- Mermaid (pinned 11.17.2, GitHub's version, Q-30) only runs inside the sandbox page.

## Requirements

FR-MD-01, FR-MD-02 (alerts, footnotes, anchors, emoji), FR-MD-03 (properties view), FR-MD-04 (Mermaid, errors with
line numbers, theme, zoom/pan/full screen), FR-MD-05 (math), FR-MD-06 (highlighting, label, copy), FR-MD-07 (link
classification and clicks), FR-MD-08 (relative images incl. `.drawio.svg`/`.drawio.png`), FR-MD-09 (sanitizing),
FR-MD-10 (outline, anchor scrolling), FR-MD-11 (unknown syntax literal), FR-MD-12 (extensions), NFR-03, NFR-07,
NFR-08 and Q-28 (images from other websites: click to load); FR-GIT-03 / FR-GIT-07 (a page holding git's markers).
FR-MD-13 (print and export). Design: design-specs/Main.md, PipelineDiagram.md, Source.md §2.5.

## Performance (NFR-03)

`test/cache.test.ts` benchmark on the prototype's 1,000-line page (270 units: 25 TypeScript blocks, 110 formulas,
tables, 100 footnotes), Node 22, medians of 5, run alone (2026-10-01):

| Case | Total | of which parse (`@gitedit/markdown`) | of which this pipeline |
| --- | --- | --- | --- |
| page switch, empty block cache (worker warm) | 184-229 ms | 107-127 ms | 77-98 ms |
| one-paragraph edit (1 unit re-rendered) | 101-155 ms | 97-147 ms | 4-7 ms |
| `prewarm()` in a fresh worker | 673 ms | | |
| first page after `prewarm()` | 476 ms | | |

On a shared, loaded machine (other test runs in parallel) the same benchmark measured page switch 343-456 ms total
(parse 181-258 ms, pipeline 162-198 ms) and one-paragraph edit 210-226 ms total (pipeline 8 ms): the parse dominates;
the test asserts generous budgets (pipeline < 600 ms cold, < 150 ms warm) and writes the numbers to `RENDER_BENCH_OUT`.

The first highlight of a grammar compiles its regexes (TypeScript about 190 ms), so call `prewarm()` when the
markdown worker starts. In Chromium (browser check) the Main board page renders in 140-216 ms and commits in 10-22 ms.

## TODO

- [x] Markdown worker wiring (`packages/app/src/workers/markdownCore.ts`, app owner): `createPageRenderer` with the
      workspace link index as `classifyLink`, the asset scheme as `assetUrl`, `prewarm()`
- [x] `Rendered.tsx` (app owner): `commitBlocks` + one `createMermaidHost` per window (`services/real/pages.ts`)
- [x] Desktop (desktop owner): the sandbox built with `sandboxViteConfig` (`apps/desktop/scripts/build.mjs`) and served
      by `handleRenderProtocol`
- [x] MathJax fallback for expressions KaTeX rejects (IMPLEMENTATION 3.5, F26): `mathjax.ts`, Read, the preview,
      rendered diffs and the editor's formulas (the app's editor host renders them in the background)
- [x] Plain `.drawio` viewer: in the app (the diagram viewer screen and the page previews over `@gitedit/drawio`'s
      `DrawioRenderer`), not in this package
- [x] Print and export (FR-MD-13): `buildExportDocument` (one self-contained HTML file of one page or a folder), the
      app's menu items and the desktop's Save dialog, PDF and print in main
- [x] Remote-image privacy setting (Q-28): `data-remote-src` in the pipeline, `RemoteImageGate` in the DOM commit
- [x] git's conflict regions shown as their lines in Read and the split preview (FR-GIT-03, FR-GIT-07; `conflicts.ts`)
- [x] Leftover marker lines of a file git reports as conflicted (`RenderRequest.conflicted`), and the region markup for
      Edit (`./conflicts`: `conflictHast`, `regionOfText`; FR-GIT-03, FR-GIT-07)
- [x] A network-level backstop for "Click to load" on desktop (B7): main's request filter lets an `https:` image of
      the app through only from a host the user loaded an image from (`@gitedit/platform-electron/main`
      `createRemoteImageBackstop`); the gate is asked before the DOM commit's own memory, so it hears of every image
      that loads

## Tests

`pnpm vitest run --project render` (Node; `dom.test.ts`, `sandbox.test.ts` and `export.test.ts` run in jsdom): sanitizer XSS vectors,
GitHub parity on the prototype fixtures (`test/fixtures/github*.html` are GitHub's real output), git's conflict regions
(`conflicts.test.ts`: lines and offsets, the page around them as without them, lists, fences and raw HTML a region
cuts, examples in code, front matter, diff3, empty versions, lone markers, escaping, cache), math and errors,
the MathJax fallback (`mathjax.test.ts`: what KaTeX rejects renders, both rejecting keeps KaTeX's error, font
ranges from the bundle only, no links/classes/styles/remote URLs in the output, macro and size limits, no state between
formulas, the allow-list writer; `math-fallback.test.ts`: what is memoized), Shiki lazy grammars, alerts/emoji/anchors/footnotes, links and assets, cache behaviour, the NFR-03 benchmark, Mermaid
error normalization and the sandbox protocol, DOM commit, zoom, Trusted Types policy, images from other websites (no
remote `src`/`srcset` in pipeline output for Markdown, raw HTML, pictures and linked images; the DOM commit holds
back remote URLs in any HTML, placeholders, pressing one / "Load all", gates switching both ways, URL classification,
gate keys as the browser resolves them (non-ASCII, spaces, entities, `https:host`), picture sources and `srcset`s on
another host staying held), and no remote URL in Mermaid SVG or its CSS (`themeCSS`, `@import`, `image-set()`,
escaped `url(`, `style` and presentation attributes, `<image>` / `<feImage>` / `<use>` hrefs) in both sanitizers;
print and export (`export.test.ts`: no script or app URL in the file, pictures inline, images from other websites as
links or kept, diagrams in a shadow root or as source and error, links inside the file and unlinked ones, a folder's
contents and per-page ids, `light-dark()` and fonts in the CSS).

Browser check (Chromium via Playwright, CSP with Trusted Types enforced, sandbox on a second origin):
`node packages/render/test/browser/check.mjs [outDir]` writes screenshots and `report.json`.
