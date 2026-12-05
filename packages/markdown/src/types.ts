import type { Root, RootContent } from 'mdast';

/**
 * Types shared by the parser, source maps and raw-syntax detectors.
 * All ranges are UTF-16 offsets into the canonical LF text that was parsed (`@gitedit/text`).
 */

export interface Range {
  readonly from: number;
  readonly to: number;
}

/** Top-level block kinds. `alert` = GitHub `> [!NOTE]` style blockquote; `mermaid` = a ```mermaid fence. */
export type BlockKind =
  | 'frontmatter'
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'blockquote'
  | 'alert'
  | 'code'
  | 'mermaid'
  | 'math'
  | 'table'
  | 'thematicBreak'
  | 'html'
  | 'definition'
  | 'footnoteDefinition'
  /** Unknown dialect syntax found by a raw-syntax detector (FR-MD-11, FR-EDIT-14). */
  | 'raw';

export type AlertType = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION';

export interface BlockEntry {
  /** Stable within one parse: `b<index>`. The editor keeps its own ids across edits (md-bridge BlockId). */
  readonly id: string;
  readonly kind: BlockKind;
  /** Source range of the block (without the trailing blank lines). */
  readonly range: Range;
  /** The mdast node (positions are absolute offsets into the parsed text). */
  readonly node: RootContent;
  /** For headings: depth 1-6. */
  readonly depth?: number;
  /** For `code` / `mermaid`: the info string's first word. */
  readonly lang?: string;
  /** For alerts. */
  readonly alertType?: AlertType;
  /**
   * Set when a block-scope raw range ({@link RawRange}) covers this whole block: which detector matched. `kind`
   * stays the CommonMark kind (render shows unknown dialects as literal text, like GitHub); md-bridge treats the
   * range as a verbatim atom (FR-EDIT-14, FR-MD-11).
   */
  readonly rawDetector?: string;
}

/**
 * A source range that must be kept byte for byte (unknown dialect syntax, FR-MD-11, FR-EDIT-14). Produced by the
 * raw-syntax detectors (`./rawsyntax`).
 */
export interface RawRange {
  readonly detector: string;
  /** `block`: whole top-level blocks (possibly spanning several mdast nodes); `inline`: inside a textblock. */
  readonly scope: 'block' | 'inline';
  readonly range: Range;
  /** Short human label for the raw block header, e.g. "MkDocs admonition". */
  readonly label: string;
}

export interface FrontMatter {
  readonly kind: 'yaml';
  /** Whole block including both `---` fences. */
  readonly range: Range;
  /** The YAML text between the fences. */
  readonly valueRange: Range;
  readonly raw: string;
  /** Parsed value when it is a mapping; `null` when empty or invalid. */
  readonly data: Readonly<Record<string, unknown>> | null;
  readonly error?: { readonly message: string; readonly line: number };
}

export interface ParseDiagnostic {
  readonly severity: 'info' | 'warning' | 'error';
  readonly code: string;
  readonly message: string;
  readonly range: Range;
}

export interface ParsedDocument {
  /** Exactly the canonical text that was parsed. */
  readonly text: string;
  readonly mdast: Root;
  readonly frontMatter: FrontMatter | null;
  /** Top-level blocks in source order. */
  readonly blocks: readonly BlockEntry[];
  readonly diagnostics: readonly ParseDiagnostic[];
  /** {@link PARSER_VERSION} used; part of cache keys. */
  readonly parserVersion: string;
  /**
   * Raw-syntax ranges found by the detectors selected in {@link ParseOptions.rawSyntax} (sorted, non-overlapping).
   * Absent when the document was built without detectors (`rawSyntax: 'none'`, or hand-made test documents).
   */
  readonly raw?: readonly RawRange[];
}

export interface ParseOptions {
  /**
   * Raw-syntax detectors to run (Q-10): detector ids and/or profile names (`mkdocs`, `docusaurus`, `hugo`,
   * `jekyll`, `docfx`, `github`, `wiki`, `all`). Default: all built-in detectors. Results land in
   * {@link ParsedDocument.raw}; block kinds do not change.
   */
  rawSyntax?: readonly string[] | 'all' | 'none';
}
