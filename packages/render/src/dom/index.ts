/**
 * DOM side of rendering (renderer main thread only; must not import `react`).
 *
 * - {@link commitBlocks}: keyed DOM reconciliation by block key, so Mermaid, KaTeX and scroll state survive edits.
 *   The visible viewport is committed first, the rest in idle slices, with `content-visibility: auto`. HTML enters
 *   the DOM only through {@link htmlPolicy} (Trusted Types, `require-trusted-types-for 'script'`).
 * - {@link createMermaidHost}: a hidden cross-origin iframe on `gitedit-render://mermaid/` talking over a
 *   MessageChannel (never `window.postMessage('*')`); results go through DOMPurify into a shadow root.
 * - {@link attachDiagramZoom}: `@panzoom/panzoom` with Ctrl/Cmd + wheel, pinch, drag to pan, fit-to-width, reset and
 *   the zoom readout ("100%"). Full screen is an in-app overlay (`mountMermaidFigure`).
 *
 * - Images from other websites (Q-28, NFR-08): {@link RemoteImageGate} decides whether they load; otherwise
 *   {@link applyRemoteImages} puts a placeholder button in front ("Image from <host>. Press to load").
 *
 * - Print and export (FR-MD-13): {@link buildExportDocument} turns rendered pages into one self-contained HTML file
 *   (no script, images as `data:` URLs, diagrams as SVG); {@link exportCss} prepares the inlined stylesheet.
 *
 * Requirement IDs: FR-MD-04, FR-MD-06 (copy), FR-MD-07 (link clicks, anchors), FR-MD-10 (anchor scrolling), NFR-03,
 * NFR-07, NFR-08 (remote images).
 */
export { commitBlocks, detectTheme, type CommitHandle, type CommitOptions } from './commit';
export { htmlPolicy, HTML_POLICY_NAME, type HtmlPolicy, type TrustedTypePolicyLike } from './policy';
export { createMermaidHost, frameOrigin, mermaidCacheKey, type MermaidHostOptions } from './host';
export { attachDiagramZoom, formatZoom, type DiagramZoom, type DiagramZoomOptions } from './zoom';
export { mountMermaidFigure, type MermaidFigure, type MountOptions } from './figure';
export { anchorId, findAnchorTarget, ID_PREFIX } from './anchors';
export { purifySvg, purifyToFragment, ALLOWED_URI } from './purify';
export {
  buildExportDocument,
  exportCss,
  exportCssFonts,
  exportCsp,
  resolveLightDark,
  EXPORT_UNLINKED_CLASS,
  type ExportedDocument,
  type ExportHooks,
  type ExportOptions,
  type ExportPage,
} from './export';
export { icon, ICONS, type IconName } from './icons';
export {
  applyRemoteImages,
  holdRemoteImages,
  isOwnOriginImageUrl,
  isRemoteImageUrl,
  LOAD_ALL_IMAGES_LABEL,
  placeholderOf,
  placeLoadAll,
  REMOTE_IMAGE_CLASS,
  remoteImageHost,
  remoteImageKey,
  remoteImageTexts,
  type RemoteImageGate,
  type RemoteImageMode,
} from './remote-images';
