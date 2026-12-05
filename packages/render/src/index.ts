/**
 * @gitedit/render — mdast → hast → per-block HTML pipeline, GitHub sanitize schema, block cache, Mermaid / math /
 * code adapters (D-09). The root entry is DOM-free (worker); `@gitedit/render/dom` holds the DOM commit, pan/zoom
 * and the Mermaid sandbox host; `@gitedit/render/sandbox` is the code that runs inside the sandbox iframe.
 *
 * Requirement IDs: FR-MD-01..10, FR-MD-12 (renderer extensions), FR-MD-13 (export, later), NFR-03, NFR-07.
 */
export * from './types';
export * from './pipeline';
export * from './sanitize';
export * from './mermaid';
export { type CodePalette, type ShikiHighlighter, type ShikiHighlighterOptions, plainCodeHtml } from './highlight';
export { KATEX_OPTIONS, mathErrorMessage } from './math';
export {
  defaultClassifyLink,
  gitEditAssetUrl,
  normalizeUri,
  REMOTE_SRC_ATTR,
  REMOTE_SRCSET_ATTR,
  resolveAssetSrc,
  rewriteSrcset,
  splitHref,
  type ResolvedAsset,
} from './links';
export {
  CONFLICT_LABELS,
  CONFLICT_NOTES,
  conflictHast,
  conflictHtml,
  conflictNote,
  insideConflict,
  parseAroundConflicts,
  regionOfText,
  shownConflicts,
  type ConflictFinder,
  type ConflictLine,
  type ConflictMarkers,
  type ConflictNote,
  type ConflictRegion,
} from './conflicts';
export { replaceEmoji, emojiFor } from './emoji';
export { ALERT_TITLES, alertIconSvg } from './alerts';
export { frontMatterView, propertyView } from './frontmatter';
export { htmlBalance, headingText, RENDER_VERSION } from './plan';
export { MERMAID_CAPTION } from './transform';
export { hashString } from './hash';
