/**
 * Offset helpers over canonical text. Offsets are UTF-16 code-unit offsets; lines and columns shown to the user
 * are **1-based** ("Ln 47, Col 2" in the status bar), with the column counted in UTF-16 units + 1, which is what
 * CodeMirror reports too. Git line numbers (diff hunks, blame) are 1-based line numbers over the same lines.
 */

export interface Position {
  /** 1-based line number. */
  readonly line: number;
  /** 1-based column (UTF-16 units from the line start, plus one). */
  readonly column: number;
}

export interface LineInfo {
  /** 1-based. */
  readonly number: number;
  /** Offset of the first character. */
  readonly from: number;
  /** Offset of the line's `\n` (or text length for the last line). */
  readonly to: number;
}

/** Precomputed line starts for fast offset <-> position conversion. Immutable; rebuild after edits. */
export class LineIndex {
  readonly #starts: number[];
  readonly length: number;

  constructor(text: string) {
    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    this.#starts = starts;
    this.length = text.length;
  }

  get lineCount(): number {
    return this.#starts.length;
  }

  /** Line containing `offset` (clamped to the text). An offset on a `\n` belongs to the line it ends. */
  lineAt(offset: number): LineInfo {
    const o = clamp(offset, 0, this.length);
    let lo = 0;
    let hi = this.#starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.#starts[mid]! <= o) lo = mid;
      else hi = mid - 1;
    }
    return this.line(lo + 1);
  }

  /** Line by 1-based number (clamped). */
  line(n: number): LineInfo {
    const i = clamp(n, 1, this.#starts.length) - 1;
    const from = this.#starts[i]!;
    const to = i + 1 < this.#starts.length ? this.#starts[i + 1]! - 1 : this.length;
    return { number: i + 1, from, to };
  }

  positionAt(offset: number): Position {
    const l = this.lineAt(offset);
    return { line: l.number, column: clamp(offset, 0, this.length) - l.from + 1 };
  }

  /** Offset of a 1-based position; columns past the line end clamp to the line end. */
  offsetAt(pos: Position): number {
    const l = this.line(pos.line);
    return clamp(l.from + pos.column - 1, l.from, l.to);
  }
}

/** One-off conversion without keeping an index. */
export function positionAt(text: string, offset: number): Position {
  return new LineIndex(text).positionAt(offset);
}

/** Formats a position like the status bar: `Ln 47, Col 2`. */
export function formatPosition(pos: Position): string {
  return `Ln ${pos.line}, Col ${pos.column}`;
}

/** Number of lines as git counts them: a final `\n` does not start another line (`"a\n"` → 1, `"a"` → 1, `""` → 0). */
export function gitLineCount(text: string): number {
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return text.endsWith('\n') ? n : n + 1;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
