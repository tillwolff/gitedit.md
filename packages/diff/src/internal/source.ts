/**
 * Source diff model (FR-DIFF-04, FR-DIFF-11): git's line diff (the xdiff port, so hunks equal `git diff`), git's
 * hunk grouping (`-U<context>`), word highlights per change group (see linegroups.ts) and the heading next to each
 * `@@` range. Ignore-whitespace compares lines with all whitespace removed (`git diff -w`).
 */
import type { SourceDiffHunk, SourceDiffLine, SourceDiffModel, SourceDiffOptions } from '../types';
import { presentGroup } from './linegroups';
import { classify, splitRecords, stripEol, wsKey } from './lines';
import { xdiff, type XdChange } from './xdiff';

export function sourceDiff(oldText: string, newText: string, o: SourceDiffOptions = {}): SourceDiffModel {
  const ignoreWhitespace = o.ignoreWhitespace === true;
  const context = Math.max(0, o.context ?? 3);
  const theta = o.similarityThreshold ?? 0.5;
  const ra = splitRecords(oldText);
  const rb = splitRecords(newText);
  const [ha, hb] = classify([ra, rb], ignoreWhitespace ? wsKey : (r) => r) as [Int32Array, Int32Array];
  const changes = xdiff(ha, hb);
  const la = ra.map(stripEol);
  const lb = rb.map(stripEol);

  const lines: SourceDiffLine[] = [];
  /** Index in `lines` where each change starts / ends. */
  const spans: { from: number; to: number; change: XdChange }[] = [];
  let i = 0;
  let j = 0;
  let additions = 0;
  let deletions = 0;
  const equal = (until: number) => {
    for (; i < until; i++, j++) lines.push({ op: 'equal', oldNo: i + 1, newNo: j + 1, text: lb[j]! });
  };
  for (const c of changes) {
    equal(c.i1);
    const from = lines.length;
    const dels = la.slice(c.i1, c.i1 + c.chg1);
    const adds = lb.slice(c.i2, c.i2 + c.chg2);
    for (const sb of presentGroup(dels, adds, theta)) {
      sb.dels.forEach((k, n) => {
        const w = sb.delWords[n];
        lines.push(
          w ? { op: 'delete', oldNo: c.i1 + k + 1, newNo: null, text: dels[k]!, words: w } : { op: 'delete', oldNo: c.i1 + k + 1, newNo: null, text: dels[k]! },
        );
      });
      sb.adds.forEach((k, n) => {
        const w = sb.addWords[n];
        lines.push(
          w ? { op: 'insert', oldNo: null, newNo: c.i2 + k + 1, text: adds[k]!, words: w } : { op: 'insert', oldNo: null, newNo: c.i2 + k + 1, text: adds[k]! },
        );
      });
    }
    deletions += c.chg1;
    additions += c.chg2;
    i = c.i1 + c.chg1;
    j = c.i2 + c.chg2;
    spans.push({ from, to: lines.length, change: c });
  }
  equal(ra.length);

  const headsOld = headingIndex(la);
  const headsNew = headingIndex(lb);
  const hunks: SourceDiffHunk[] = [];
  let k = 0;
  while (k < spans.length) {
    // git's xdl_get_hunk: join changes whose gap is at most 2 * context lines.
    let last = k;
    while (last + 1 < spans.length) {
      const a = spans[last]!.change;
      const b = spans[last + 1]!.change;
      if (b.i1 - (a.i1 + a.chg1) > 2 * context) break;
      last++;
    }
    const first = spans[k]!;
    const end = spans[last]!;
    const ctxBefore = Math.min(context, first.change.i1);
    const tail = Math.min(context, ra.length - (end.change.i1 + end.change.chg1));
    const start = first.from - ctxBefore;
    const stop = end.to + tail;
    const s1 = first.change.i1 - ctxBefore;
    const s2 = first.change.i2 - ctxBefore;
    const c1 = end.change.i1 + end.change.chg1 + tail - s1;
    const c2 = end.change.i2 + end.change.chg2 + tail - s2;
    const oldStart = c1 ? s1 + 1 : s1;
    const newStart = c2 ? s2 + 1 : s2;
    const fc = first.change;
    // The heading in force on the line before the first change (equal on both sides).
    const heading = fc.i2 > 0 ? headsNew[fc.i2 - 1] : fc.i1 > 0 ? headsOld[fc.i1 - 1] : undefined;
    hunks.push({
      oldStart,
      oldLines: c1,
      newStart,
      newLines: c2,
      header: `@@ -${oldStart}${c1 === 1 ? '' : `,${c1}`} +${newStart}${c2 === 1 ? '' : `,${c2}`} @@`,
      context: heading ?? '',
      lines: lines.slice(start, stop),
      start,
      end: stop,
    });
    k = last + 1;
  }
  return { hunks, additions, deletions, lines, context, ignoreWhitespace };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;

/** Plain heading text: inline markup stripped. */
export function headingText(raw: string): string {
  return unlink(raw)
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const isBlank = (c: string | undefined) => c === ' ' || c === '\t';
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/**
 * ATX heading text of `line`, or `null` when it is no ATX heading. Same result as
 * `/^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/` (group 2, `''` when absent), as a linear scan: the regex
 * backtracks polynomially on long runs of blanks (#196, CodeQL js/polynomial-redos).
 */
export function atxHeadingText(line: string): string | null {
  let i = 0;
  while (i < 3 && line[i] === ' ') i++;
  let j = i;
  while (line[j] === '#') j++;
  if (j === i || j - i > 6 || (j < line.length && !isBlank(line[j])) || LINE_BREAK.test(line.slice(j))) return null;
  let from = j;
  while (isBlank(line[from])) from++;
  // The lazy text stops before the trailing blanks, or before ` ##` closing hashes preceded by blanks.
  let to = line.length;
  while (to > from && isBlank(line[to - 1])) to--;
  let hashes = to;
  while (hashes > from && line[hashes - 1] === '#') hashes--;
  if (hashes < to) {
    let blanks = hashes;
    while (blanks > from && isBlank(line[blanks - 1])) blanks--;
    if (blanks < hashes) to = blanks;
  }
  return line.slice(from, to);
}

/**
 * Replaces links and images by their label. Same result as `raw.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')`, as a
 * linear scan: the regex rescans to the end of the text from every `[` (#196, CodeQL js/polynomial-redos).
 */
export function unlink(raw: string): string {
  let out = '';
  let last = 0;
  let close = -2;
  let paren = -2;
  for (let open = raw.indexOf('['); open !== -1; open = raw.indexOf('[', open + 1)) {
    // `[^\]]*` ends at the first `]`; `[^)]*` at the first `)` after `](`. Both searches only move forward.
    if (close !== -1 && close <= open) close = raw.indexOf(']', open + 1);
    if (close === -1) break;
    if (raw[close + 1] !== '(') continue;
    if (paren !== -1 && paren < close + 2) paren = raw.indexOf(')', close + 2);
    if (paren === -1) break;
    const start = open > last && raw[open - 1] === '!' ? open - 1 : open;
    out += raw.slice(last, start) + raw.slice(open + 1, close);
    last = paren + 1;
    open = paren;
  }
  return out + raw.slice(last);
}

/**
 * For each line, the nearest heading at or above it (`undefined` before the first heading). Fence-aware; front
 * matter at the top is skipped; setext headings count.
 */
export function headingIndex(lines: readonly string[]): (string | undefined)[] {
  const out: (string | undefined)[] = Array.from({ length: lines.length });
  let current: string | undefined;
  let fence: string | null = null;
  let start = 0;
  if (lines[0] === '---') {
    const close = lines.findIndex((l, n) => n > 0 && (l === '---' || l === '...'));
    if (close > 0) start = close + 1;
  }
  for (let n = 0; n < start; n++) out[n] = undefined;
  for (let n = start; n < lines.length; n++) {
    const line = lines[n]!;
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null;
    } else if (f) fence = f[1]!;
    else {
      const h = atxHeadingText(line);
      if (h !== null) current = headingText(h);
      else if (n > start && SETEXT.test(line)) {
        const prev = lines[n - 1]!;
        if (prev.trim() && atxHeadingText(prev) === null && !/^ {0,3}([-*+]|\d+[.)])\s/.test(prev) && !/^ {0,3}>/.test(prev)) {
          current = headingText(prev);
          if (n > 0) out[n - 1] = current;
        }
      }
    }
    out[n] = current;
  }
  return out;
}
