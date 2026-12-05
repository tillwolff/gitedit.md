/**
 * The data of a file preview (FR-ASSET-12..14, D-40). Every type here is plain data and structured-clone safe: the
 * markdown worker builds it and hands it to the renderer's main thread over RPC.
 */

/**
 * What a file is shown as (FR-ASSET-12):
 * - `markdown`: a page (opened in the Page screen, never previewed here),
 * - `diagram`: a draw.io file (the diagram viewer),
 * - `image`, `pdf`, `video`, `audio`: shown from the file's URL; the renderer decodes them,
 * - `table` (CSV, TSV), `spreadsheet` (Excel), `document` (Word), `slides` (PowerPoint): converted into {@link FileContent},
 * - `code` (a language Shiki knows), `text` (other text files): highlighted or plain text with line numbers,
 * - `binary`: anything else; there is no preview, only the kind and the size.
 */
export type FileKind =
  | 'markdown'
  | 'diagram'
  | 'image'
  | 'pdf'
  | 'video'
  | 'audio'
  | 'table'
  | 'spreadsheet'
  | 'document'
  | 'slides'
  | 'code'
  | 'text'
  | 'binary';

export interface FileType {
  readonly kind: FileKind;
  /** What the user reads: "PDF document", "Excel workbook", "TypeScript", "CSV table", "ZIP archive". */
  readonly label: string;
  /** The Shiki language id for `code` (`typescript`, `python`); `null` otherwise. */
  readonly language: string | null;
}

/** Zero-based, inclusive cell range (merged cells of a spreadsheet). */
export interface CellRange {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

/** One sheet of a workbook, or the only one of a CSV/TSV file. Cells are display strings. */
export interface TableSheet {
  readonly name: string;
  /** The rows shown, at most {@link PREVIEW_LIMITS}`.tableRows` × `.tableColumns`; short rows are not padded. */
  readonly rows: readonly (readonly string[])[];
  /** Rows in the whole sheet (also those left out). */
  readonly rowCount: number;
  /** Columns of the widest row in the whole sheet. */
  readonly columnCount: number;
  /** Rows or columns were left out because the sheet is larger than the limits. */
  readonly truncated: boolean;
  /** Merged cells (spreadsheets), clipped to the rows and columns shown. */
  readonly merges: readonly CellRange[];
}

export interface SlideParagraph {
  readonly text: string;
  /** Outline level: 0 for top-level text, 1+ for nested bullets. */
  readonly level: number;
}

/** The text of one slide (PowerPoint is previewed as text: titles, bullets, notes). */
export interface SlideText {
  /** 1-based slide number in presentation order. */
  readonly number: number;
  readonly title: string | null;
  readonly paragraphs: readonly SlideParagraph[];
  readonly notes: readonly string[];
}

/** Why a file has no converted preview. */
export type NoPreviewReason = 'binary' | 'too-large' | 'unreadable';

/**
 * The character set a table or text file was read in when it is not UTF-8 (nor UTF-16 with a BOM): Windows-1252,
 * what Excel's "CSV (Comma delimited)" and other Windows programs write on Western European systems. The view says so.
 */
export type PreviewCharset = 'windows-1252';

/**
 * A converted preview (FR-ASSET-12). `document.html` and `code.html` are safe to commit through `trustedHtml()`:
 * Word documents go through the GitHub sanitize schema (images only as `data:` URLs), code is Shiki output or escaped
 * text.
 */
export type FileContent =
  | { readonly kind: 'table'; readonly sheets: readonly TableSheet[]; readonly charset?: PreviewCharset }
  /** A PDF file's bytes, for the PDF viewer (pdf.js). */
  | { readonly kind: 'pdf'; readonly data: Uint8Array }
  /**
   * A Word document or a presentation for the viewer frame (D-40: docx-preview, pptx-renderer in a sandbox page):
   * the file's bytes and a key of its content (the git blob id), under which the frame keeps what it rendered.
   */
  | { readonly kind: 'office'; readonly format: OfficeFormat; readonly data: Uint8Array; readonly key: string }
  | { readonly kind: 'document'; readonly html: string }
  | { readonly kind: 'slides'; readonly slides: readonly SlideText[] }
  | {
      readonly kind: 'code';
      readonly html: string;
      /** `null` for plain text. */
      readonly language: string | null;
      /** Lines of the whole file. */
      readonly lineCount: number;
      /** Only the first {@link PREVIEW_LIMITS}`.codeLines` lines are shown. */
      readonly truncated: boolean;
      readonly charset?: PreviewCharset;
    }
  | { readonly kind: 'none'; readonly reason: NoPreviewReason; readonly message: string };

/** The formats of the Word and PowerPoint viewer frame. */
export type OfficeFormat = 'docx' | 'pptx';

/** One row of two aligned table versions (FR-ASSET-14). */
export interface RowCompare {
  readonly op: 'same' | 'changed' | 'added' | 'removed';
  /** Row index in the old sheet's `rows`; `null` for added rows. */
  readonly old: number | null;
  /** Row index in the new sheet's `rows`; `null` for removed rows. */
  readonly new: number | null;
  /** Columns whose cell differs (`changed` rows only). */
  readonly cells: readonly number[];
}

/** Two versions of a sheet, rows aligned (sheets are matched by name). */
export interface SheetCompare {
  readonly name: string;
  readonly status: 'same' | 'changed' | 'added' | 'removed';
  /** Index into the old / new `sheets`; `null` when the sheet is not on that side. */
  readonly old: number | null;
  readonly new: number | null;
  readonly rows: readonly RowCompare[];
  readonly counts: { readonly added: number; readonly removed: number; readonly changed: number };
}

export interface TableCompare {
  readonly sheets: readonly SheetCompare[];
}

/**
 * Size limits of the previews (NFR-03: a preview never holds up the app). Larger files show what fits and say so, or
 * show no preview with the reason.
 */
export const PREVIEW_LIMITS = {
  /** Text and code files read for a preview. */
  textBytes: 4 * 1024 * 1024,
  /** Lines shown of a text or code file. */
  codeLines: 20_000,
  /** Characters highlighted; longer files are shown as plain text. */
  highlightChars: 200_000,
  /** Word, Excel and PowerPoint files (the zip file itself). */
  officeBytes: 32 * 1024 * 1024,
  /** All the parts read out of one Office file, unpacked (guards against zip bombs). */
  officeUnpackedBytes: 160 * 1024 * 1024,
  /** Rows and columns shown per sheet. */
  tableRows: 2_000,
  tableColumns: 200,
  /** Sheets shown of one workbook. */
  sheets: 50,
  /** Slides shown of one presentation. */
  slides: 500,
} as const;
