/**
 * Tokenizer of the full-text index (FR-SRCH-01, IMPLEMENTATION 3.8 "Tokenizer"): regex word runs (letters, marks,
 * numbers, connector punctuation), `Intl.Segmenter` only for Han, Kana, Hangul and Thai runs, since it is about 10x
 * slower. Keys are lowercased and folded (NFKD without combining marks), so `Übersicht` matches `ubersicht` and
 * `ﬁle` matches `file`. Offsets are UTF-16 offsets into the original text, so snippets highlight what was written.
 */

export interface Token {
  /** Folded, lowercased form used as the index key. */
  readonly key: string;
  /** Half-open UTF-16 range in the tokenized text. */
  readonly from: number;
  readonly to: number;
}

/** Longest key kept; longer runs (hashes, base64) are cut so they cannot bloat the vocabulary. */
export const MAX_TOKEN_LENGTH = 64;

const WORD = /[\p{L}\p{M}\p{N}\p{Pc}]+/gu;
const SEGMENTED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const SEGMENTED_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}ー々]+/gu;
const MARKS = /\p{M}/gu;
const ASCII_WORD = /^[a-z0-9_]+$/;

let segmenter: Intl.Segmenter | null | undefined;
const wordSegmenter = (): Intl.Segmenter | null => {
  if (segmenter === undefined) segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
  return segmenter;
};

/**
 * Lowercase, compatibility-decompose and drop combining marks (`Ärger` → `arger`, `Ｔｅｓｔ` → `test`). Kana, Han,
 * Hangul and Thai keep their marks (a dakuten changes the word), they are only NFKC-normalized (half-width kana).
 */
export function foldKey(s: string): string {
  const lower = s.toLowerCase();
  if (ASCII_WORD.test(lower)) return lower.length > MAX_TOKEN_LENGTH ? lower.slice(0, MAX_TOKEN_LENGTH) : lower;
  const folded = SEGMENTED.test(lower) ? lower.normalize('NFKC') : lower.normalize('NFKD').replace(MARKS, '').normalize('NFC');
  const key = folded.length > 0 ? folded : lower;
  return key.length > MAX_TOKEN_LENGTH ? key.slice(0, MAX_TOKEN_LENGTH) : key;
}

/** Calls `emit` for every token of `text` in order. */
export function forEachToken(text: string, emit: (key: string, from: number, to: number) => void): void {
  // `matchAll` works on a copy of the regex, so a nested call (from `emit`) cannot reset this loop's position.
  for (const m of text.matchAll(WORD)) {
    if (!SEGMENTED.test(m[0])) emit(foldKey(m[0]), m.index, m.index + m[0].length);
    else mixedRun(m[0], m.index, emit);
  }
}

/** A word run with Han/Kana/Hangul/Thai in it (`API設計`): plain parts stay whole, the rest goes through the segmenter. */
function mixedRun(run: string, at: number, emit: (key: string, from: number, to: number) => void): void {
  let last = 0;
  for (const s of run.matchAll(SEGMENTED_RUN)) {
    if (s.index > last) emit(foldKey(run.slice(last, s.index)), at + last, at + s.index);
    segment(s[0], at + s.index, emit);
    last = s.index + s[0].length;
  }
  if (last < run.length) emit(foldKey(run.slice(last)), at + last, at + run.length);
}

/**
 * Token boundaries only (no keys), for snippets: `[from0, to0, from1, to1, …]` of the first `limit` tokens. Yields the
 * same tokens as {@link forEachToken} in the same order, so index `i` matches a stored term sequence; skipping the
 * folding makes it about three times faster.
 */
export function tokenBounds(text: string, limit = Infinity): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(WORD)) {
    if (out.length >= limit * 2) break;
    const run = m[0];
    if (!SEGMENTED.test(run)) out.push(m.index, m.index + run.length);
    else mixedRun(run, m.index, (_k, from, to) => out.push(from, to));
  }
  if (out.length > limit * 2) out.length = limit * 2;
  return out;
}

function segment(run: string, at: number, emit: (key: string, from: number, to: number) => void): void {
  const seg = wordSegmenter();
  if (!seg) {
    // No segmenter: one token per character (still finds every word, ranks a little worse).
    let i = 0;
    for (const ch of run) {
      emit(foldKey(ch), at + i, at + i + ch.length);
      i += ch.length;
    }
    return;
  }
  for (const s of seg.segment(run)) {
    if (s.isWordLike === false) continue;
    emit(foldKey(s.segment), at + s.index, at + s.index + s.segment.length);
  }
}

export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  forEachToken(text, (key, from, to) => out.push({ key, from, to }));
  return out;
}
