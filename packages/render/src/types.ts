import type { RelPath } from '@gitedit/platform';
import type { BlockKind, ParsedDocument, AlertType } from '@gitedit/markdown';
import type { Root as HastRoot } from 'hast';

/**
 * Render pipeline contract (D-09, IMPLEMENTATION 3.5):
 *
 * ```text
 * canonical text -> micromark/mdast (cached by OID) -> mdast-util-to-hast -> [hast-util-raw if HTML] -> GFM tagfilter
 *   -> hast-util-sanitize (GitHub schema) -> trusted transforms: heading slugs, alerts, emoji, KaTeX, Shiki,
 *      code label + copy button, link classification, asset URLs, data-src offsets
 *   -> per-block HTML keyed by block hash -> keyed DOM commit (main thread, one Trusted Types policy)
 * ```
 *
 * Everything except the Mermaid layout and the DOM commit runs in the markdown worker.
 * Targets (NFR-03): 1,000-line page with 340 blocks renders in < 300 ms cold (measured 195 ms), 85 ms warm after a
 * one-paragraph edit. Output is GitHub-compatible (FR-MD-01/02/05/06/09; S-4 parity ≥ 98% of blocks).
 */

export type Theme = 'light' | 'dark';

export interface RenderRequest {
  /** Page path; relative links and images resolve against its folder. */
  readonly path: RelPath;
  /** Canonical text. */
  readonly text: string;
  /** Revision for asset URLs (time travel, diff); `null` = working tree. */
  readonly rev: string | null;
  readonly theme: Theme;
  /** Reuse a parse from the caller (same text). */
  readonly parsed?: ParsedDocument;
  /** Emit `data-src-from/to` on block elements and formulas (Read mode, split preview). Default `true`. */
  readonly sourceOffsets?: boolean;
  /** Compact typography for the Source split preview (Source.md §2.5). */
  readonly variant?: 'page' | 'preview' | 'diff';
  /**
   * The page's `conflict-marker-size` (`.gitattributes`) when the caller knows it, for the renderer's conflict finder
   * (`PageRendererOptions.conflicts`). Absent: the finder tells git's marker lengths from the text.
   */
  readonly conflictMarkerSize?: number;
  /**
   * git reports the file as conflicted (unmerged, or left with markers by Sync's or Put my changes back's overlap): the
   * finder takes marker lines of the page's length as git's even when their region is incomplete (FR-GIT-03), and they
   * show as leftover marker lines. Absent or `false` in every other file and for old versions.
   */
  readonly conflicted?: boolean;
}

/** Classification of a link at render time (FR-MD-07). The DOM commit wires clicks from `data-link-*`. */
export type RenderedLinkKind = 'internal-page' | 'internal-asset' | 'anchor' | 'external' | 'broken';

export interface RenderedLink {
  readonly href: string;
  readonly kind: RenderedLinkKind;
  /** Resolved repo path for internal links, anchor id for `#x`. */
  readonly target: string | null;
  readonly blockKey: string;
}

export interface RenderedBlock {
  /** Hash of kind + source slice + referenced definitions (+ theme for Mermaid/code). Stable across edits elsewhere. */
  readonly key: string;
  /**
   * `conflict`: a region between git's conflict markers, shown as its lines in a `div.ge-conflict` (the note, then
   * every line with its own `data-src-from/to`; `PageRendererOptions.conflicts`).
   */
  readonly kind: BlockKind | 'conflict';
  /** Canonical source range. */
  readonly from: number;
  readonly to: number;
  /** Sanitized HTML (trusted after the pipeline). Mermaid blocks contain a placeholder element. */
  readonly html: string;
  /** Present for Mermaid blocks: the DOM side renders them in the sandbox. */
  readonly mermaid?: { readonly source: string; readonly startLine: number };
  readonly alertType?: AlertType;
  /** 1-based line of `from`. */
  readonly line?: number;
  /**
   * The block contains raw HTML from the document: the DOM commit runs DOMPurify over it as a second pass
   * (IMPLEMENTATION 3.11) before it reaches the Trusted Types sink.
   */
  readonly rawHtml?: boolean;
}

export interface OutlineItem {
  /** Anchor id without the `user-content-` prefix (e.g. `deploy-steps`). */
  readonly id: string;
  readonly text: string;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly from: number;
}

export type PropertyKind = 'string' | 'number' | 'boolean' | 'date' | 'list' | 'object' | 'null';

export interface PropertyView {
  readonly key: string;
  /** Display string (`"deploy, operations"`, `2026-09-12`). */
  readonly display: string;
  readonly kind: PropertyKind;
  readonly value: unknown;
}

export interface FrontMatterView {
  readonly properties: readonly PropertyView[];
  /** Properties shown as pills (Main.md: title and description are not pills). */
  readonly pills: readonly PropertyView[];
  readonly error: { readonly message: string; readonly line: number } | null;
}

export interface RenderDiagnostic {
  readonly severity: 'info' | 'warning' | 'error';
  readonly code: 'mermaid-syntax' | 'math-syntax' | 'broken-link' | 'missing-image' | 'raw-html-removed' | 'unknown-language';
  readonly message: string;
  readonly from: number;
  readonly to: number;
  /** 1-based line in the page (Mermaid errors: fence start + error line). */
  readonly line?: number;
}

export interface RenderResult {
  readonly path: RelPath;
  readonly title: string;
  readonly blocks: readonly RenderedBlock[];
  readonly outline: readonly OutlineItem[];
  readonly frontMatter: FrontMatterView | null;
  readonly links: readonly RenderedLink[];
  readonly diagnostics: readonly RenderDiagnostic[];
  readonly durationMs: number;
}

/**
 * Hooks the pipeline calls (provided by the workspace link index and the shell's asset scheme). Both must be pure
 * and fast: they run for every link on every render and their results are part of the block cache keys. `#anchor`
 * hrefs never reach `classifyLink` (they are always `anchor`). Hrefs arrive in rendered form (`normalizeUri`-encoded,
 * e.g. `my%20page.md#x`). `defaultClassifyLink` and `gitEditAssetUrl` are reference implementations.
 */
export interface RenderHooks {
  classifyLink(fromPage: RelPath, href: string): { kind: RenderedLinkKind; target: string | null };
  /** URL for an image/asset: `gitedit-asset://<repoId>/<rev|worktree>/<path>` on desktop (never `blob:` for SVG). */
  assetUrl(path: RelPath, rev: string | null): string;
}

/**
 * Renderer extension (FR-MD-12, IMPLEMENTATION 3.5 "Extension point"), the built-in subset for v1: fence handlers by
 * language (PlantUML, admonition dialects) and a hast transform that runs after sanitizing. Extension output is
 * trusted, so extensions are built in only (Q-34). `name@version` is part of every block cache key.
 */
export interface RendererExtension {
  readonly name: string;
  readonly version: string;
  /** Fence renderers keyed by lower-case info-string language. Returning `null` falls back to a code block. */
  readonly fences?: Readonly<Record<string, (code: string, meta: { lang: string; info: string | null }) => Promise<{ html: string } | null>>>;
  /** Runs on each block's sanitized hast after the built-in transforms. Must keep the tree safe. */
  transform?(tree: HastRoot, context: { path: RelPath; rev: string | null }): void;
}

export interface MermaidRenderRequest {
  readonly source: string;
  readonly theme: Theme;
  /** 1-based line of the fence's first content line (for error reporting). */
  readonly startLine: number;
  readonly cacheKey: string;
}

export interface MermaidRenderResult {
  /** DOMPurify-sanitized SVG, rendered in the sandbox (NFR-07). */
  readonly svg?: string;
  readonly width: number;
  readonly height: number;
  /** Text description for `role="img"` (NFR-11). */
  readonly ariaLabel: string;
  /**
   * Syntax or render error. `line` is the 1-based line **in the page** (`startLine` + diagram line - 1, FR-MD-04);
   * `diagramLine` is the line inside the diagram source.
   */
  readonly error?: { readonly message: string; readonly line: number; readonly column?: number; readonly diagramLine?: number };
}

export interface MermaidRenderer {
  render(req: MermaidRenderRequest, o?: { signal?: AbortSignal }): Promise<MermaidRenderResult>;
  /** Parse only (worker, no DOM): syntax errors normalized to `{ line, column, message }`. */
  validate?(source: string): Promise<MermaidRenderResult['error'] | null>;
}

export interface MathRenderer {
  /** KaTeX (`trust: false`, `maxExpand` limit, HTML + MathML). Throws on invalid TeX (then try `renderFallback`). */
  renderInline(tex: string): string;
  renderDisplay(tex: string): string;
  /**
   * MathJax 4 (SVG + MathML, loaded lazily) for a formula KaTeX rejects (F26, IMPLEMENTATION 3.5 "Math"). Rejects when
   * MathJax cannot render it either; the caller then shows KaTeX's error.
   */
  renderFallback?(tex: string, display: boolean): Promise<string>;
}

export interface CodeHighlighter {
  /** Shiki with the JS regex engine (no WASM, CSP); grammars load on demand; `github-light/dark` via CSS variables. */
  highlight(code: string, lang: string | null): Promise<string>;
  /** Languages available for the code block language picker (FR-EDIT-09). */
  languages(): readonly { id: string; label: string; aliases: readonly string[] }[];
}
