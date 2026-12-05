import { GitEditError } from '@gitedit/platform';
import { attr, decodeXml, elements, firstElement, officeDocumentPath, openPackage, partText, relationships, resolvePart, textOf } from './ooxml';
import { PREVIEW_LIMITS, type CellRange, type TableSheet } from './types';

/**
 * Excel workbooks (`.xlsx`, `.xlsm`; FR-ASSET-12) as tables of display strings: every worksheet in workbook order
 * (very hidden sheets and chart sheets left out), shared and inline strings, booleans, errors, formula results (the
 * cached value Excel saved; nothing is recalculated), merged cells, and numbers shown the way their format mostly
 * says: dates and times as ISO dates (`2026-09-28`, `14:30`), percentages, fixed decimals, thousands separators and
 * currency text around the number. Other format details (colours, conditions, fractions) are not applied.
 */
export function readXlsx(bytes: Uint8Array): TableSheet[] {
  const pkg = openPackage(bytes, (name) => /\.(xml|rels)$/i.test(name) && !/^xl\/(media|printerSettings|externalLinks)\//i.test(name));
  const workbookPath = officeDocumentPath(pkg) ?? 'xl/workbook.xml';
  const workbook = partText(pkg, workbookPath);
  if (workbook === null) throw new GitEditError('PARSE_ERROR', 'This file is not an Excel workbook.');
  const dir = workbookPath.slice(0, workbookPath.lastIndexOf('/'));
  const rels = relationships(pkg, workbookPath);
  const date1904 = /^(1|true)$/.test(attr(firstElement(workbook, 'workbookPr')?.attrs ?? '', 'date1904') ?? '');

  let shared: string[] = [];
  let styles: NumberFormats = { formats: [] };
  for (const r of rels.values()) {
    if (r.type.endsWith('/sharedStrings')) shared = readSharedStrings(partText(pkg, r.target) ?? '');
    else if (r.type.endsWith('/styles')) styles = readStyles(partText(pkg, r.target) ?? '');
  }
  if (shared.length === 0) {
    const fallback = partText(pkg, `${dir}/sharedStrings.xml`);
    if (fallback) shared = readSharedStrings(fallback);
  }

  const sheets: TableSheet[] = [];
  for (const s of elements(workbook, 'sheet')) {
    if (sheets.length >= PREVIEW_LIMITS.sheets) break;
    if (attr(s.attrs, 'state') === 'veryHidden') continue;
    const name = attr(s.attrs, 'name') ?? `Sheet ${sheets.length + 1}`;
    const id = attr(s.attrs, 'r:id') ?? attr(s.attrs, 'id');
    const rel = id ? rels.get(id) : undefined;
    if (rel && !rel.type.endsWith('/worksheet')) continue;
    const xml = partText(pkg, rel?.target ?? resolvePart(dir, `worksheets/sheet${sheets.length + 1}.xml`));
    if (xml === null) continue;
    sheets.push(readSheet(name, xml, shared, styles, date1904));
  }
  return sheets;
}

function readSharedStrings(xml: string): string[] {
  const out: string[] = [];
  for (const si of elements(xml, 'si')) out.push(textOf(si.inner.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '')));
  return out;
}

// --- number formats ----------------------------------------------------------------------------------------------

interface NumberFormats {
  /** Format code per cell style index (`s` attribute), `null` for General. */
  readonly formats: readonly (string | null)[];
}

/** Excel's built-in number formats that change how a value reads (the others are General-like). */
const BUILTIN: Readonly<Record<number, string>> = {
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  14: 'yyyy-mm-dd',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'yyyy-mm-dd h:mm',
  37: '#,##0 ;(#,##0)',
  38: '#,##0 ;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mm:ss.0',
  48: '##0.0E+0',
};

function readStyles(xml: string): NumberFormats {
  const custom = new Map<number, string>();
  for (const f of elements(xml, 'numFmt')) {
    const id = Number(attr(f.attrs, 'numFmtId'));
    const code = attr(f.attrs, 'formatCode');
    if (Number.isFinite(id) && code !== null) custom.set(id, code);
  }
  const xfs = firstElement(xml, 'cellXfs');
  const formats: (string | null)[] = [];
  for (const xf of elements(xfs?.inner ?? '', 'xf')) {
    const id = Number(attr(xf.attrs, 'numFmtId') ?? '0');
    // 27-36 and 50-58 are the East Asian built-in date formats; they read as dates.
    formats.push(custom.get(id) ?? BUILTIN[id] ?? ((id >= 27 && id <= 36) || (id >= 50 && id <= 58) ? 'yyyy-mm-dd' : null));
  }
  return { formats };
}

/** The format code with quoted text, escapes, fill characters and `[Red]`-style brackets removed (elapsed `[h]` kept). */
function bareCode(section: string): string {
  return section
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    .replace(/\[(?![hms]+\])[^\]]*\]/gi, '');
}

function isDateCode(code: string): boolean {
  return /[dmyhs]/i.test(bareCode(code.split(';')[0] ?? '')) && !/^general$/i.test(code.trim());
}

/** Excel's serial date (days since 1899-12-30; the 1904 system counts from 1904-01-01) as an ISO date and/or time. */
export function formatExcelDate(serial: number, code: string, date1904 = false): string {
  const bare = bareCode(code.split(';')[0] ?? '');
  const hasDate = /[dy]/i.test(bare) || (/m/i.test(bare) && !/[hs]/i.test(bare));
  const hasTime = /[hs]/i.test(bare);
  let days = date1904 ? serial + 1462 : serial;
  // Excel's 1900 system counts a 29 February 1900 that never was: serials before it are one day off.
  if (!date1904 && serial < 60) days += 1;
  const ms = Math.round((days - 25569) * 86_400_000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const p = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  const secs = /s/i.test(bare) || d.getUTCSeconds() !== 0;
  const time = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}${secs ? `:${p(d.getUTCSeconds())}` : ''}`;
  if (hasDate && hasTime) return `${date} ${time}`;
  if (hasTime) {
    // Elapsed hours (`[h]:mm`) can pass 24.
    if (/\[h+\]/i.test(bare)) {
      const total = Math.round(serial * 86_400);
      return `${Math.floor(total / 3600)}:${p(Math.floor((total % 3600) / 60))}${secs ? `:${p(total % 60)}` : ''}`;
    }
    return time;
  }
  return date;
}

/** A number the way a (simple) format code shows it: percent, decimals, grouping, currency text around it. */
export function formatExcelNumber(value: number, code: string | null): string {
  if (code === null || /^general$/i.test(code.trim())) return generalNumber(value);
  const sections = code.split(';');
  const negative = value < 0 && sections.length > 1;
  const section = (negative ? sections[1] : sections[0]) ?? '';
  const bare = bareCode(section);
  if (/E\+/i.test(bare) || !/[0#?]/.test(bare)) return generalNumber(value);
  const percent = bare.includes('%');
  const decimals = /\.([0#?]+)/.exec(bare)?.[1]?.length ?? 0;
  const minDecimals = /\.(0+)/.exec(bare)?.[1]?.length ?? 0;
  const grouping = /[0#?],[0#?]/.test(bare);
  const shown = (negative ? Math.abs(value) : value) * (percent ? 100 : 1);
  const num = shown.toLocaleString('en-US', { minimumFractionDigits: minDecimals, maximumFractionDigits: decimals, useGrouping: grouping });
  const literal = (s: string) => (/"([^"]*)"/.exec(s)?.[1] ?? /\[\$([^\]-]*)[^\]]*\]/.exec(s)?.[1] ?? '').trim();
  const firstDigit = section.search(/[0#?]/);
  const lastDigit = Math.max(section.lastIndexOf('0'), section.lastIndexOf('#'), section.lastIndexOf('?'));
  const prefix = literal(section.slice(0, firstDigit)) || (/^[$€£¥]/.exec(section)?.[0] ?? '');
  const suffix = literal(section.slice(lastDigit + 1));
  const sign = negative && section.trim().startsWith('(') ? ['(', ')'] : negative ? ['-', ''] : ['', ''];
  return `${sign[0]}${prefix}${num}${percent ? '%' : ''}${suffix ? (suffix.length > 1 ? ` ${suffix}` : suffix) : ''}${sign[1]}`;
}

/** General format: up to 15 significant digits, the way Excel shows a stored double. */
function generalNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(value.toPrecision(15)));
}

// --- sheets --------------------------------------------------------------------------------------------------------

/** `B12` → `{ col: 1, row: 11 }` (zero-based); `null` when it is not a cell reference. */
export function parseCellRef(ref: string): { readonly col: number; readonly row: number } | null {
  const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/i.exec(ref.trim());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1]!.toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(m[2]) - 1 };
}

function readSheet(name: string, xml: string, shared: readonly string[], styles: NumberFormats, date1904: boolean): TableSheet {
  const maxRows = PREVIEW_LIMITS.tableRows;
  const maxCols = PREVIEW_LIMITS.tableColumns;
  const rows: string[][] = [];
  let rowCount = 0;
  let columnCount = 0;
  let next = 0;
  const data = firstElement(xml, 'sheetData')?.inner ?? '';
  for (const r of elements(data, 'row')) {
    const rowNumber = Number(attr(r.attrs, 'r'));
    const index = Number.isFinite(rowNumber) && rowNumber > 0 ? rowNumber - 1 : next;
    next = index + 1;
    if (index >= maxRows) {
      // Past the limit only the size counts: the row number and its widest cell.
      if (!/<(?:\w+:)?(?:v|is)\b/.test(r.inner)) continue;
      rowCount = Math.max(rowCount, index + 1);
      for (const m of r.inner.matchAll(/\sr="([A-Z]{1,3})\d+"/g)) {
        const col = parseCellRef(`${m[1]}1`)?.col;
        if (col !== undefined && col >= columnCount) columnCount = col + 1;
      }
      continue;
    }
    const cells: string[] = [];
    let nextCol = 0;
    let hasValue = false;
    for (const c of elements(r.inner, 'c')) {
      const ref = attr(c.attrs, 'r');
      const col = (ref ? parseCellRef(ref)?.col : undefined) ?? nextCol;
      nextCol = col + 1;
      const value = cellValue(c.attrs, c.inner, shared, styles, date1904);
      if (value === '') continue;
      columnCount = Math.max(columnCount, col + 1);
      hasValue = true;
      if (col >= maxCols) continue;
      while (cells.length < col) cells.push('');
      cells[col] = value;
    }
    if (!hasValue) continue;
    while (rows.length < index) rows.push([]);
    rows[index] = cells;
    rowCount = Math.max(rowCount, index + 1);
  }
  const merges: CellRange[] = [];
  for (const m of elements(firstElement(xml, 'mergeCells')?.inner ?? '', 'mergeCell')) {
    const [a, b] = (attr(m.attrs, 'ref') ?? '').split(':');
    const from = a ? parseCellRef(a) : null;
    const to = b ? parseCellRef(b) : from;
    if (!from || !to || from.row >= rows.length || from.col >= maxCols) continue;
    merges.push({ top: from.row, left: from.col, bottom: Math.min(to.row, rows.length - 1), right: Math.min(to.col, maxCols - 1) });
  }
  return { name, rows, rowCount, columnCount, truncated: rowCount > rows.length || columnCount > maxCols, merges };
}

function cellValue(attrs: string, inner: string, shared: readonly string[], styles: NumberFormats, date1904: boolean): string {
  const type = attr(attrs, 't') ?? 'n';
  if (type === 'inlineStr') return textOf(firstElement(inner, 'is')?.inner ?? '');
  const v = firstElement(inner, 'v');
  if (!v) return '';
  const raw = decodeXml(v.inner);
  switch (type) {
    case 's':
      return shared[Number(raw)] ?? '';
    case 'b':
      return raw === '1' ? 'TRUE' : 'FALSE';
    case 'str':
    case 'e':
      return raw;
    case 'd':
      return raw.replace(/T00:00:00(\.0+)?Z?$/, '');
    default: {
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(n)) return raw;
      const style = Number(attr(attrs, 's') ?? '0');
      const code = styles.formats[style] ?? null;
      if (code !== null && isDateCode(code)) return formatExcelDate(n, code, date1904);
      return formatExcelNumber(n, code);
    }
  }
}
