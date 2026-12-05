/**
 * CSV and TSV (FR-ASSET-12): RFC 4180 with the usual leniencies: `,` `;` `\t` or `|` as the delimiter (detected from
 * the first lines outside quotes), quoted fields with `""` escapes and line breaks, CRLF / LF / CR, a missing final
 * line break, and stray quotes inside unquoted fields kept as text.
 */

export type Delimiter = ',' | ';' | '\t' | '|';

const CANDIDATES: readonly Delimiter[] = [',', ';', '\t', '|'];

/**
 * The delimiter of `text`: the candidate that appears most consistently (same count on most of the first 20 lines,
 * outside quotes). `.tsv` files pass `'\t'` instead of guessing. Defaults to `,`.
 */
export function detectDelimiter(text: string): Delimiter {
  const lines = sampleLines(text, 20);
  let best: Delimiter = ',';
  let bestScore = 0;
  for (const d of CANDIDATES) {
    const counts = lines.map((l) => countOutsideQuotes(l, d));
    const nonZero = counts.filter((c) => c > 0);
    if (nonZero.length === 0) continue;
    // The most common count, and how many lines share it.
    const freq = new Map<number, number>();
    for (const c of nonZero) freq.set(c, (freq.get(c) ?? 0) + 1);
    let mode = 0;
    let modeLines = 0;
    for (const [c, n] of freq) if (n > modeLines || (n === modeLines && c > mode)) [mode, modeLines] = [c, n];
    const score = modeLines * 1000 + mode;
    if (score > bestScore) [best, bestScore] = [d, score];
  }
  return best;
}

function sampleLines(text: string, max: number): string[] {
  const out: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length && out.length < max; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) {
      if (i > start) out.push(text.slice(start, i));
      if (c === '\r' && text[i + 1] === '\n') i++;
      start = i + 1;
    }
  }
  if (out.length < max && start < text.length) out.push(text.slice(start));
  return out;
}

function countOutsideQuotes(line: string, d: string): number {
  let n = 0;
  let quoted = false;
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === d) n++;
  }
  return n;
}

export interface ParsedDelimited {
  readonly rows: string[][];
  /** All rows of the text (also those beyond `maxRows`). */
  readonly rowCount: number;
  /** Fields of the widest row (over all rows). */
  readonly columnCount: number;
}

/**
 * Parses delimited text into rows of fields. Only the first `maxRows` rows are kept (the rest are counted), and an
 * empty last line (the final line break) is not a row. A BOM is dropped.
 */
export function parseDelimited(text: string, o: { readonly delimiter?: Delimiter; readonly maxRows?: number } = {}): ParsedDelimited {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const d = o.delimiter ?? detectDelimiter(src);
  const maxRows = o.maxRows ?? Number.POSITIVE_INFINITY;
  const rows: string[][] = [];
  let rowCount = 0;
  let columnCount = 0;
  let row: string[] = [];
  let field = '';
  let quoted = false;
  /** The current field started with a quote (only then are `""` escapes and the closing quote special). */
  let inQuotes = false;
  let rowHasContent = false;

  const endField = () => {
    row.push(field);
    field = '';
    quoted = false;
    inQuotes = false;
  };
  const endRow = () => {
    endField();
    rowCount++;
    if (row.length > columnCount) columnCount = row.length;
    if (rows.length < maxRows) rows.push(row);
    row = [];
    rowHasContent = false;
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === '' && !quoted) {
      inQuotes = true;
      quoted = true;
      rowHasContent = true;
      continue;
    }
    if (c === d) {
      rowHasContent = true;
      endField();
      continue;
    }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      endRow();
      continue;
    }
    field += c;
    rowHasContent = true;
  }
  if (rowHasContent || field !== '' || row.length > 0) endRow();
  return { rows, rowCount, columnCount };
}

/** Writes rows back as CSV (quotes fields that need it); the inverse of {@link parseDelimited} for tests and text diffs. */
export function toDelimited(rows: readonly (readonly string[])[], delimiter: Delimiter = ','): string {
  return rows.map((r) => r.map((f) => (needsQuotes(f, delimiter) ? `"${f.replace(/"/g, '""')}"` : f)).join(delimiter)).join('\n');
}

function needsQuotes(f: string, d: string): boolean {
  return f.includes(d) || f.includes('"') || f.includes('\n') || f.includes('\r');
}
