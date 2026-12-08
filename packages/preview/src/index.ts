/**
 * @gitedit/preview — read-only previews of the files of a repository (FR-ASSET-12..14, D-40): what a file is shown as
 * (`fileTypeOf`), the converted previews of tables (CSV, TSV, Excel), code and text, and the simple views of Word and
 * PowerPoint files (`buildFilePreview`, run in the markdown worker), the text a file is compared by (`fileText`), two
 * versions of a table side by side (`compareTables`), and the protocol of the Word and PowerPoint viewer frame
 * (`./viewer`). DOM-free and Node-free; `./dom` renders PDF pages with pdf.js, `src/viewer/` is the frame's page.
 */
export * from './types';
export { extensionOf, fileTypeOf, isConvertedKind, isMediaKind, isOfficeKind, sniffKind } from './kinds';
export { detectDelimiter, parseDelimited, toDelimited, type Delimiter, type ParsedDelimited } from './csv';
export { buildFilePreview, fileText, noPreview, sheetsText, slidesText, type BuildPreviewOptions, type Highlight } from './build';
export { compareTables } from './compare';
export { formatExcelDate, formatExcelNumber, parseCellRef, readXlsx } from './xlsx';
export { readPptx } from './pptx';
export { docxToHtml, docxToText, sanitizeDocumentHtml } from './docx';
export { checkPackageSize } from './ooxml';
export { findInPage, findInText, foldQuery, pdfPageText, runAt, type PdfPageText, type PdfTextMatch, type PdfTextRun } from './pdfText';
