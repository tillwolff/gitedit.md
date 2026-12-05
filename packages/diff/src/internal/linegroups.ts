/**
 * Presentation of one change group of a line diff (deleted lines replaced by inserted lines), shared by the source
 * diff and code blocks in the rendered diff:
 *
 * 1. Lines are paired by similarity (Dice on word bigrams ≥ θ, order-preserving).
 * 2. The group splits into sub-blocks where only one side has lines between two pairs, so a paragraph inserted before
 *    an edited line shows as its own insertion instead of being zipped against the edit (Compare.md source rows).
 * 3. Word highlights: a sub-block with as many deleted as inserted lines highlights each similar pair (lines without
 *    a partner get no highlights; the line tint says enough). Otherwise (a reflowed paragraph) the joined texts are
 *    word-diffed and the highlights split back onto the lines; a line that changed completely gets none.
 */
import { dice, lineSimilarity, pairRuns, profile, type Profile } from './similarity';
import { wordDiff, type TextRun } from './words';

export interface SubBlock {
  /** Indices into the group's old / new lines. */
  readonly dels: readonly number[];
  readonly adds: readonly number[];
  readonly delWords: readonly (readonly TextRun[] | undefined)[];
  readonly addWords: readonly (readonly TextRun[] | undefined)[];
}

const MAX_JOINED = 20_000;

export function presentGroup(oldLines: readonly string[], newLines: readonly string[], theta = 0.5): SubBlock[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0 || m === 0) return [{ dels: range(0, n), adds: range(0, m), delWords: [], addWords: [] }];
  // A reflowed paragraph (line count changed, no blank line on either side) is word-diffed as one text.
  if (n !== m && !oldLines.some(blank) && !newLines.some(blank)) {
    const joined = joinedWords(oldLines, newLines, range(0, n), range(0, m), theta);
    if (joined) return [{ dels: range(0, n), adds: range(0, m), ...joined }];
  }
  const pa: (Profile | undefined)[] = [];
  const pb: (Profile | undefined)[] = [];
  const pairs = pairRuns(
    n,
    m,
    (i, j) =>
      lineSimilarity(
        oldLines[i]!,
        newLines[j]!,
        () => (pa[i] ??= profile(oldLines[i]!)),
        () => (pb[j] ??= profile(newLines[j]!)),
      ),
    theta,
  );
  const pairOfOld = new Map<number, number>(pairs.map(([i, j]) => [i, j]));

  // Split into sub-blocks.
  const blocks: { dels: number[]; adds: number[] }[] = [];
  let cur = { dels: [] as number[], adds: [] as number[] };
  const flush = () => {
    if (cur.dels.length || cur.adds.length) blocks.push(cur);
    cur = { dels: [], adds: [] };
  };
  let pi = 0;
  let pj = 0;
  const gap = (i1: number, j1: number) => {
    const ud = range(pi, i1);
    const ua = range(pj, j1);
    if (ud.length === 0 && ua.length > 0) {
      flush();
      blocks.push({ dels: [], adds: ua });
    } else if (ua.length === 0 && ud.length > 0) {
      flush();
      blocks.push({ dels: ud, adds: [] });
    } else {
      cur.dels.push(...ud);
      cur.adds.push(...ua);
    }
  };
  for (const [i, j] of pairs) {
    gap(i, j);
    cur.dels.push(i);
    cur.adds.push(j);
    pi = i + 1;
    pj = j + 1;
  }
  gap(n, m);
  flush();

  return blocks.map((b) => {
    const delWords: (TextRun[] | undefined)[] = b.dels.map(() => undefined);
    const addWords: (TextRun[] | undefined)[] = b.adds.map(() => undefined);
    if (b.dels.length === 0 || b.adds.length === 0) return { ...b, delWords, addWords };
    if (b.dels.length === b.adds.length) {
      b.dels.forEach((i, k) => {
        const j = pairOfOld.get(i);
        if (j === undefined) return;
        const kj = b.adds.indexOf(j);
        if (kj < 0) return;
        const w = wordDiff(oldLines[i]!, newLines[j]!);
        delWords[k] = w.old;
        addWords[kj] = w.new;
      });
      return { ...b, delWords, addWords };
    }
    return { ...b, ...(joinedWords(oldLines, newLines, b.dels, b.adds, theta) ?? { delWords, addWords }) };
  });
}

const blank = (l: string) => l.trim() === '';

/** Word diff of the joined lines, split back per line (`null` when the texts are too different or too long). */
function joinedWords(
  oldLines: readonly string[],
  newLines: readonly string[],
  dels: readonly number[],
  adds: readonly number[],
  theta: number,
): { delWords: (TextRun[] | undefined)[]; addWords: (TextRun[] | undefined)[] } | null {
  const oldJoined = dels.map((i) => oldLines[i]!).join('\n');
  const newJoined = adds.map((j) => newLines[j]!).join('\n');
  if (oldJoined.length + newJoined.length > MAX_JOINED || dice(profile(oldJoined), profile(newJoined)) < theta) return null;
  const w = wordDiff(oldJoined, newJoined);
  return {
    delWords: splitRuns(w.old, dels.length).map((r) => (hasEqualText(r) ? r : undefined)),
    addWords: splitRuns(w.new, adds.length).map((r) => (hasEqualText(r) ? r : undefined)),
  };
}

function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i < to; i++) out.push(i);
  return out;
}

/** Splits runs of a `\n`-joined text back into `count` lines. */
export function splitRuns(runs: readonly TextRun[], count: number): TextRun[][] {
  const lines: TextRun[][] = [[]];
  for (const r of runs) {
    const parts = r.text.split('\n');
    parts.forEach((p, k) => {
      if (k > 0) lines.push([]);
      if (p) lines[lines.length - 1]!.push({ op: /^\s*$/.test(p) ? '' : r.op, text: p });
    });
  }
  while (lines.length < count) lines.push([]);
  return lines.slice(0, count).map(mergeRuns);
}

function mergeRuns(runs: TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (last && last.op === r.op) out[out.length - 1] = { op: r.op, text: last.text + r.text };
    else out.push(r);
  }
  return out;
}

function hasEqualText(runs: readonly TextRun[]): boolean {
  return runs.some((r) => r.op === '' && /\S/.test(r.text)) && runs.some((r) => r.op !== '');
}
