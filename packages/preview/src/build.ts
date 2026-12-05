import { GitEditError, isGitEditError, throwIfAborted } from '@gitedit/platform';
import { normalizeLineBreaks, tryDecode } from '@gitedit/text';
import { parseDelimited, toDelimited, type Delimiter } from './csv';
import { docxToHtml, docxToText } from './docx';
import { fileTypeOf, isOfficeKind, sniffKind } from './kinds';
import { readPptx } from './pptx';
import { readXlsx } from './xlsx';
import { PREVIEW_LIMITS, type FileContent, type FileType, type PreviewCharset, type SlideText, type TableSheet } from './types';

/** Highlights code (`@gitedit/render`'s Shiki highlighter in the markdown worker); `null` language = plain text. */
export type Highlight = (code: string, language: string) => Promise<string>;

export interface BuildPreviewOptions {
  /** Without it code is shown as plain text (tests, shells without Shiki). */
  readonly highlight?: Highlight;
  readonly signal?: AbortSignal;
}

/**
 * The converted preview of a file (FR-ASSET-12): tables, code and text, and the simple views of Word documents (HTML)
 * and presentations (their text) for when the viewer frame cannot show them. Images, PDFs, video and audio never come
 * here; Markdown pages and diagrams have screens of their own.
 * Files that cannot be shown resolve to `{ kind: 'none' }` with the reason in the app's words; only cancellation
 * rejects.
 */
export async function buildFilePreview(path: string, bytes: Uint8Array, o: BuildPreviewOptions = {}): Promise<FileContent> {
  throwIfAborted(o.signal);
  const named = fileTypeOf(path);
  const type = sniffKind(named, bytes);
  const codePage = mayUseWindowsCodePage(named);
  try {
    switch (type.kind) {
      case 'table': {
        const t = decodeText(bytes, codePage);
        return { kind: 'table', sheets: [tableSheet(path, t.text, type)], ...charsetOf(t) };
      }
      case 'spreadsheet':
        return { kind: 'table', sheets: readXlsx(bytes) };
      case 'document':
        return { kind: 'document', html: await docxToHtml(bytes) };
      case 'slides':
        return { kind: 'slides', slides: readPptx(bytes) };
      case 'code':
      case 'text':
      case 'markdown':
      case 'diagram': {
        const t = decodeText(bytes, codePage);
        return { ...(await codeContent(t.text, type.kind === 'code' ? type.language : null, o)), ...charsetOf(t) };
      }
      default:
        return { kind: 'none', reason: 'binary', message: 'GitEdit has no preview for this kind of file.' };
    }
  } catch (err) {
    if (isGitEditError(err, 'CANCELLED')) throw err;
    return noPreview(err);
  }
}

/** The reason of a failed conversion as a {@link FileContent} of kind `none`. */
export function noPreview(err: unknown): FileContent {
  if (isGitEditError(err, 'TOO_LARGE')) return { kind: 'none', reason: 'too-large', message: 'This file is too large to preview.' };
  if (isGitEditError(err, 'ENCODING_UNSUPPORTED')) return { kind: 'none', reason: 'binary', message: 'This file is not text that GitEdit can read.' };
  const message = isGitEditError(err) ? err.message : 'This file could not be read: it is damaged or not in the format its name says.';
  return { kind: 'none', reason: 'unreadable', message };
}

interface PreviewText {
  readonly text: string;
  readonly charset?: PreviewCharset;
}

const charsetOf = (t: PreviewText): { charset?: PreviewCharset } => (t.charset ? { charset: t.charset } : {});

/**
 * Tables, code and text files named so (`.csv`, `.ps1`, `.txt`) may be in the Windows code page. Not pages and
 * diagrams, which must be UTF-8 (the page codec), nor files that are text only by their bytes (an unknown name).
 */
const mayUseWindowsCodePage = (named: FileType): boolean => named.kind === 'table' || named.kind === 'code' || named.kind === 'text';

/**
 * The text of a file for its preview (FR-ASSET-12). With `windowsCodePage`, bytes that are not UTF-8 (nor UTF-16 with a
 * BOM) and hold no NUL are read as Windows-1252, what Excel and other Windows programs write on Western European
 * systems; the view says so ({@link PreviewCharset}).
 */
function decodeText(bytes: Uint8Array, windowsCodePage = false): PreviewText {
  // Large text files show their beginning, cut at the last line break before the limit: in the bytes, so the cut
  // never splits a character (a UTF-8 decoder refuses a half character at the end, which read as "not text").
  const shown = bytes.byteLength > PREVIEW_LIMITS.textBytes ? bytes.subarray(0, headEnd(bytes, PREVIEW_LIMITS.textBytes)) : bytes;
  const t = readText(shown, windowsCodePage);
  if (!t) throw new GitEditError('ENCODING_UNSUPPORTED', 'This file is not text that GitEdit can read.');
  return t;
}

function readText(bytes: Uint8Array, windowsCodePage: boolean): PreviewText | null {
  const d = tryDecode(bytes);
  if (d) return { text: d.text };
  if (!windowsCodePage || bytes.includes(0)) return null;
  return { text: normalizeLineBreaks(decodeWindows1252(bytes)), charset: 'windows-1252' };
}

/** Code points of the Windows-1252 bytes 0x80..0x9F (WHATWG Encoding); every other byte is its own code point. */
const WINDOWS_1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d,
  0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

/** Windows-1252 bytes as text (a table, not `TextDecoder`, whose `latin1` reading of 0x80..0x9F differs by runtime). */
function decodeWindows1252(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    const codes = Array.from(bytes.subarray(i, i + 8192), (b) => (b >= 0x80 && b <= 0x9f ? WINDOWS_1252_HIGH[b - 0x80]! : b));
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join('');
}

function tableSheet(path: string, text: string, type: FileType): TableSheet {
  const delimiter: Delimiter | undefined = type.label.startsWith('TSV') ? '\t' : undefined;
  const parsed = parseDelimited(text, { ...(delimiter ? { delimiter } : {}), maxRows: PREVIEW_LIMITS.tableRows });
  const rows = parsed.columnCount > PREVIEW_LIMITS.tableColumns ? parsed.rows.map((r) => r.slice(0, PREVIEW_LIMITS.tableColumns)) : parsed.rows;
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    rows,
    rowCount: parsed.rowCount,
    columnCount: parsed.columnCount,
    truncated: parsed.rowCount > rows.length || parsed.columnCount > PREVIEW_LIMITS.tableColumns,
    merges: [],
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}

/** Code and text with one `span.line` per line (the view numbers them), highlighted when the language is known. */
async function codeContent(text: string, language: string | null, o: BuildPreviewOptions): Promise<FileContent> {
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const lineCount = lines.length;
  const truncated = lineCount > PREVIEW_LIMITS.codeLines;
  const shown = truncated ? lines.slice(0, PREVIEW_LIMITS.codeLines) : lines;
  const code = shown.join('\n');
  if (language && o.highlight && code.length <= PREVIEW_LIMITS.highlightChars) {
    try {
      const html = await o.highlight(code, language);
      throwIfAborted(o.signal);
      return { kind: 'code', html, language, lineCount, truncated };
    } catch (err) {
      if (isGitEditError(err, 'CANCELLED')) throw err;
      // A grammar that fails to load: plain text below.
    }
  }
  const html = `<pre class="shiki ge-code__plain" tabindex="0"><code>${shown.map((l) => `<span class="line">${escapeHtml(l)}</span>`).join('\n')}</code></pre>`;
  return { kind: 'code', html, language: null, lineCount, truncated };
}

/**
 * The text a file is compared by in the Text view of a diff (FR-ASSET-14), or `null` when it has none (images, PDFs,
 * media, other binary files): text files as they are, Word documents one paragraph per line, Excel sheets as
 * tab-separated rows under a `Sheet: <name>` line, slides as their title, text and notes.
 */
export async function fileText(path: string, bytes: Uint8Array, o: { readonly signal?: AbortSignal } = {}): Promise<string | null> {
  throwIfAborted(o.signal);
  const named = fileTypeOf(path);
  const type = sniffKind(named, bytes);
  if (isOfficeKind(type.kind)) {
    switch (type.kind) {
      case 'document':
        return docxToText(bytes);
      case 'spreadsheet':
        return sheetsText(readXlsx(bytes));
      case 'slides':
        return slidesText(readPptx(bytes));
    }
  }
  if (type.kind === 'table' || type.kind === 'code' || type.kind === 'text' || type.kind === 'markdown' || type.kind === 'diagram') {
    return readText(bytes, mayUseWindowsCodePage(named))?.text ?? null;
  }
  // SVG images are text too.
  if (type.kind === 'image' && /\.svg$/i.test(path)) return tryDecode(bytes)?.text ?? null;
  return null;
}

export function sheetsText(sheets: readonly TableSheet[]): string {
  return sheets.map((s) => [`Sheet: ${s.name}`, toDelimited(s.rows, '\t')].filter((x) => x !== '').join('\n')).join('\n\n');
}

export function slidesText(slides: readonly SlideText[]): string {
  return slides
    .map((s) =>
      [
        `Slide ${s.number}${s.title ? `: ${s.title}` : ''}`,
        ...s.paragraphs.map((p) => `${'  '.repeat(p.level)}- ${p.text}`),
        ...s.notes.map((n) => `Notes: ${n}`),
      ].join('\n'),
    )
    .join('\n\n');
}

/**
 * Where the first `limit` bytes of a text end on a character: after the last line break (UTF-16 little-endian: after
 * its second byte), else before a UTF-8 character that the limit splits.
 */
export function headEnd(bytes: Uint8Array, limit: number): number {
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
  if (utf16le || utf16be) {
    // Code units start at even offsets; a line break is 0A 00 (little-endian) or 00 0A (big-endian).
    for (let i = limit - (limit % 2) - 2; i >= 2; i -= 2)
      if (utf16le ? bytes[i] === 0x0a && bytes[i + 1] === 0 : bytes[i] === 0 && bytes[i + 1] === 0x0a) return i + 2;
    return limit - (limit % 2);
  }
  const nl = bytes.subarray(0, limit).lastIndexOf(0x0a);
  if (nl > 0) return nl + 1;
  let end = limit;
  // Back over continuation bytes to the start of the character the limit cuts.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return end;
}
