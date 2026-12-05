import { segmentWords } from './words';

/** Word profile for Dice similarity: word bigrams (and words, for texts too short to have bigrams). */
export interface Profile {
  readonly bigrams: ReadonlyMap<string, number>;
  readonly nBigrams: number;
  readonly words: ReadonlyMap<string, number>;
  readonly nWords: number;
  readonly norm: string;
}

export function profile(text: string): Profile {
  const words: string[] = [];
  for (const s of segmentWords(text.toLowerCase())) if (!s.ws && (s.wordLike || /[^\p{P}\p{S}]/u.test(s.text))) words.push(s.text);
  const bw = new Map<string, number>();
  const ww = new Map<string, number>();
  for (let i = 0; i < words.length; i++) {
    ww.set(words[i]!, (ww.get(words[i]!) ?? 0) + 1);
    if (i + 1 < words.length) {
      const k = `${words[i]} ${words[i + 1]}`;
      bw.set(k, (bw.get(k) ?? 0) + 1);
    }
  }
  return { bigrams: bw, nBigrams: Math.max(words.length - 1, 0), words: ww, nWords: words.length, norm: text.replace(/\s+/g, ' ').trim() };
}

function overlap(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small) inter += Math.min(v, big.get(k) ?? 0);
  return inter;
}

/**
 * Dice coefficient on word bigrams (IMPLEMENTATION 3.6 step 3.4); texts with fewer than two words compare on words.
 * Identical normalized texts score 1, two empty texts score 1.
 */
export function dice(a: Profile, b: Profile): number {
  if (a.norm === b.norm) return 1;
  if (a.nWords === 0 || b.nWords === 0) return 0;
  const words = (2 * overlap(a.words, b.words)) / (a.nWords + b.nWords);
  if (a.nBigrams === 0 || b.nBigrams === 0) return words;
  const bigrams = (2 * overlap(a.bigrams, b.bigrams)) / (a.nBigrams + b.nBigrams);
  // Short texts (one changed word in a short line breaks every bigram) also compare on words.
  return Math.min(a.nWords, b.nWords) < SHORT ? Math.max(bigrams, words) : bigrams;
}

const SHORT = 8;

/** Similarity of code-like text (formulas, diagrams, code, HTML): Dice on all non-space tokens, symbols included. */
export function symbolDice(a: string, b: string): number {
  if (a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()) return 1;
  const toks = (s: string) =>
    segmentWords(s)
      .filter((x) => !x.ws)
      .map((x) => x.text);
  return multisetDice(toks(a), toks(b));
}

/** Dice on multisets of strings (table cells). */
export function multisetDice(a: readonly string[], b: readonly string[]): number {
  if (!a.length && !b.length) return 1;
  const count = (xs: readonly string[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  return (2 * overlap(count(a), count(b))) / (a.length + b.length);
}

/** Cells of a Markdown table row line (`| a | b |`), or `null` for other lines. */
export function rowCells(line: string): string[] | null {
  if (!/^\s*\|/.test(line)) return null;
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.map((c) => c.trim());
}

/** Line similarity: table rows compare cell by cell, other lines on word bigrams. */
export function lineSimilarity(a: string, b: string, pa: () => Profile, pb: () => Profile): number {
  const ca = rowCells(a);
  const cb = rowCells(b);
  if (ca && cb) return multisetDice(ca, cb);
  return dice(pa(), pb());
}

/**
 * Order-preserving pairing of two runs (Needleman-Wunsch, gap cost 0): maximizes the summed score of pairs whose
 * score is at least `theta`. Returns pairs `[i, j, score]` in order. Large runs fall back to a windowed greedy pass.
 */
export function pairRuns(n: number, m: number, score: (i: number, j: number) => number, theta: number): [number, number, number][] {
  if (n === 0 || m === 0) return [];
  if (n * m > 40_000) return greedyPairs(n, m, score, theta);
  const sc = new Float64Array(n * m);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < m; j++) {
      const s = score(i, j);
      sc[i * m + j] = s >= theta ? s : 0;
    }
  const S = new Float64Array((n + 1) * (m + 1));
  const w = m + 1;
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++) S[i * w + j] = Math.max(S[(i - 1) * w + j]!, S[i * w + j - 1]!, S[(i - 1) * w + j - 1]! + sc[(i - 1) * m + j - 1]!);
  const out: [number, number, number][] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const s = sc[(i - 1) * m + j - 1]!;
    if (s > 0 && S[i * w + j] === S[(i - 1) * w + j - 1]! + s) {
      out.push([i - 1, j - 1, s]);
      i--;
      j--;
    } else if (S[i * w + j] === S[(i - 1) * w + j]) i--;
    else j--;
  }
  return out.toReversed();
}

function greedyPairs(n: number, m: number, score: (i: number, j: number) => number, theta: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  let j0 = 0;
  for (let i = 0; i < n && j0 < m; i++) {
    let best = -1;
    let bestS = theta;
    for (let j = j0; j < Math.min(m, j0 + 50); j++) {
      const s = score(i, j);
      if (s >= bestS && (best < 0 || s > bestS)) {
        best = j;
        bestS = s;
      }
    }
    if (best >= 0) {
      out.push([i, best, bestS]);
      j0 = best + 1;
    }
  }
  return out;
}
