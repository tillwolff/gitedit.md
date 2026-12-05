/**
 * Phonetic keys for the final ranking of suggestions (FR-CHECK-12, D-33): many misspellings keep the sound of the word
 * (`happend` / `happened`, `collegue` / `colleague`), so a suggestion that sounds like the misspelling is preferred to
 * one that does not, at equal edit cost. English uses Lawrence Philips' Metaphone, German the Kölner Phonetik; other
 * languages have no key. Keys are only compared with each other, never shown.
 */

const VOWELS = 'aeiou';

function isVowel(c: string | undefined): boolean {
  return c !== undefined && VOWELS.includes(c);
}

/** Lowercase ASCII letters of `word` (diacritics removed, `ß` as `ss`, other characters dropped). */
function letters(word: string): string {
  return word
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .normalize('NFD')
    .replace(/[^a-z]/g, '');
}

/** Metaphone (Philips 1990), the original rules. */
export function metaphone(word: string): string {
  let s = letters(word);
  if (s === '') return '';
  if (/^(kn|gn|pn|ae|wr)/.test(s)) s = s.slice(1);
  else if (s.startsWith('x')) s = `s${s.slice(1)}`;
  else if (s.startsWith('wh')) s = `w${s.slice(2)}`;
  let out = '';
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const c = s[i]!;
    const prev = s[i - 1];
    const next = s[i + 1];
    const next2 = s[i + 2];
    if (c === prev && c !== 'c') continue;
    switch (c) {
      case 'a':
      case 'e':
      case 'i':
      case 'o':
      case 'u':
        if (i === 0) out += c.toUpperCase();
        break;
      case 'b':
        if (!(prev === 'm' && i === n - 1)) out += 'B';
        break;
      case 'c':
        if (next === 'i' && next2 === 'a') out += 'X';
        else if (next === 'h') out += prev === 's' ? 'K' : 'X';
        else if (next === 'i' || next === 'e' || next === 'y') {
          if (prev !== 's') out += 'S';
        } else out += 'K';
        break;
      case 'd':
        out += next === 'g' && (next2 === 'e' || next2 === 'y' || next2 === 'i') ? 'J' : 'T';
        break;
      case 'g':
        if (next === 'h' && i + 2 < n && !isVowel(next2)) break;
        if (next === 'n' && (i + 2 === n || s.slice(i + 2) === 'ed')) break;
        out += (next === 'i' || next === 'e' || next === 'y') && prev !== 'g' ? 'J' : 'K';
        break;
      case 'h':
        if (prev !== undefined && 'cgpst'.includes(prev)) break;
        if (isVowel(prev) && !isVowel(next)) break;
        out += 'H';
        break;
      case 'k':
        if (prev !== 'c') out += 'K';
        break;
      case 'p':
        out += next === 'h' ? 'F' : 'P';
        break;
      case 'q':
        out += 'K';
        break;
      case 's':
        out += next === 'h' || (next === 'i' && (next2 === 'o' || next2 === 'a')) ? 'X' : 'S';
        break;
      case 't':
        if (next === 'i' && (next2 === 'a' || next2 === 'o')) out += 'X';
        else if (next === 'h') out += '0';
        else if (!(next === 'c' && next2 === 'h')) out += 'T';
        break;
      case 'v':
        out += 'F';
        break;
      case 'w':
      case 'y':
        if (isVowel(next)) out += c.toUpperCase();
        break;
      case 'x':
        out += 'KS';
        break;
      case 'z':
        out += 'S';
        break;
      default:
        out += c.toUpperCase();
    }
  }
  return out.replace(/(.)\1+/g, '$1');
}

/** Kölner Phonetik (Postel 1969). */
export function koelnerPhonetik(word: string): string {
  const s = letters(word);
  let codes = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const prev = s[i - 1];
    const next = s[i + 1] ?? '';
    let code: string;
    switch (c) {
      case 'a':
      case 'e':
      case 'i':
      case 'j':
      case 'o':
      case 'u':
      case 'y':
        code = '0';
        break;
      case 'h':
        code = '';
        break;
      case 'b':
        code = '1';
        break;
      case 'p':
        code = next === 'h' ? '3' : '1';
        break;
      case 'd':
      case 't':
        code = next !== '' && 'csz'.includes(next) ? '8' : '2';
        break;
      case 'f':
      case 'v':
      case 'w':
        code = '3';
        break;
      case 'g':
      case 'k':
      case 'q':
        code = '4';
        break;
      case 'c':
        if (i === 0) code = next !== '' && 'ahkloqrux'.includes(next) ? '4' : '8';
        else code = prev !== undefined && 'sz'.includes(prev) ? '8' : next !== '' && 'ahkoqux'.includes(next) ? '4' : '8';
        break;
      case 'x':
        code = prev !== undefined && 'ckq'.includes(prev) ? '8' : '48';
        break;
      case 'l':
        code = '5';
        break;
      case 'm':
      case 'n':
        code = '6';
        break;
      case 'r':
        code = '7';
        break;
      default:
        code = '8'; // s, z
    }
    codes += code;
  }
  const collapsed = codes.replace(/(.)\1+/g, '$1');
  return collapsed.charAt(0) + collapsed.slice(1).replaceAll('0', '');
}

/** The phonetic key function for a language (`null` when there is none). */
export function phoneticKeyFor(lang: string | undefined): ((word: string) => string) | null {
  const primary = (lang ?? '').toLowerCase().split(/[-_+]/)[0];
  if (primary === 'en') return metaphone;
  if (primary === 'de' || primary === 'gsw') return koelnerPhonetik;
  return null;
}
