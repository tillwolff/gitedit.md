/**
 * Diacritic folding for dictionaries that spell loanwords without accents (`DictionaryInfo.foldDiacritics`, D-33):
 * English SCOWL dictionaries list `cafe`, `naive`, `resume`, `fiancee`, `facade`, `Zoe`, so the accented spellings
 * writers use would all be reported.
 */

/** Combining Diacritical Marks (U+0300–U+036F): the marks folding removes. */
const MARKS_FROM = 0x300;
const MARKS_TO = 0x36f;

const isAsciiLetter = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const MARK = /^\p{M}$/u;

/**
 * `word` without the diacritics of its Latin letters, or `null` when it has none: canonical decomposition (NFD), then
 * every combining mark U+0300–U+036F that belongs to an ASCII letter is removed, and the result is recomposed (NFC).
 * `café` -> `cafe`, `naïve` -> `naive`, `Zoë` -> `Zoe`, `façade` -> `facade`, `DÉJÀ` -> `DEJA`. Letters without a
 * canonical decomposition are never folded (`ß`, `æ`, `ø`, `œ`, `ł`, `đ`), and neither are marks on them (`ǿ`) or on
 * non-Latin letters (Greek `ά`).
 */
export function foldLatinDiacritics(word: string): string | null {
  const decomposed = word.normalize('NFD');
  let out = '';
  /** The base character the current marks belong to is an ASCII letter. */
  let latin = false;
  let folded = false;
  for (const ch of decomposed) {
    const c = ch.codePointAt(0)!;
    if (c >= MARKS_FROM && c <= MARKS_TO) {
      if (latin) {
        folded = true;
        continue;
      }
    } else if (!MARK.test(ch)) latin = isAsciiLetter(c);
    // Other combining marks are kept and stay with their base letter.
    out += ch;
  }
  return folded ? out.normalize('NFC') : null;
}
