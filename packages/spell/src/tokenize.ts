/**
 * Word segmentation for spelling (FR-CHECK-12, D-33), for prose already stripped of Markdown.
 *
 * - Word characters: letters, combining marks and decimal digits (`\p{L}\p{M}\p{Nd}`); a word starts with a letter or
 *   a digit.
 * - Joiners, kept only between two word characters: the apostrophes `'` and `’`, the soft hyphen, and every WORDCHARS
 *   character that is not a letter, mark or digit (`-` and `.` for German, `·` for Catalan, `:` for Swedish).
 * - When WORDCHARS contains `.`, a word may end with one dot (`usw.`, `z.B.`, `Dr.`); when it contains `-`, a word may
 *   end with one hyphen (`Haus-` in "Haus- und Gartenarbeit") or start with one (`-laken`).
 * - Offsets are UTF-16 offsets into `text`; `text.slice(from, to) === word`; surrogate pairs are never split.
 */

export interface WordToken {
  readonly word: string;
  readonly from: number;
  readonly to: number;
}

const cache = new Map<string, RegExp>();

function classEscape(chars: Iterable<string>): string {
  let out = '';
  for (const c of chars) out += '\\]['.includes(c) || c === '^' || c === '-' ? `\\${c}` : c;
  return out;
}

const WORD_CHAR = /^[\p{L}\p{M}\p{Nd}]$/u;

/** The tokenizer pattern for a WORDCHARS string (cached). */
export function wordPattern(wordChars: string): RegExp {
  let re = cache.get(wordChars);
  if (re) return re;
  const joiners = new Set<string>(["'", '’', '­']);
  for (const c of wordChars) if (!WORD_CHAR.test(c) && c.trim() !== '') joiners.add(c);
  const core = '[\\p{L}\\p{M}\\p{Nd}]';
  const start = '[\\p{L}\\p{Nd}]';
  const join = `[${classEscape(joiners)}]`;
  const hyphen = wordChars.includes('-');
  const dot = wordChars.includes('.');
  const lead = hyphen ? `(?:(?<![\\p{L}\\p{M}\\p{Nd}])-(?=${start}))?` : '';
  const trailChars = [hyphen ? '-' : '', dot ? '.' : ''].join('');
  const trail = trailChars ? `[${classEscape(trailChars)}]?` : '';
  re = new RegExp(`${lead}${start}${core}*(?:${join}${core}+)*${trail}`, 'gu');
  if (cache.size > 64) cache.clear();
  cache.set(wordChars, re);
  return re;
}

/** Splits `text` into words (see the module comment). */
export function tokenize(text: string, o: { readonly wordChars: string }): WordToken[] {
  const re = wordPattern(o.wordChars ?? '');
  const out: WordToken[] = [];
  re.lastIndex = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    out.push({ word: m[0], from: m.index, to: m.index + m[0].length });
  }
  return out;
}
