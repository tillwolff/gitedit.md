/**
 * Several dictionaries at once (FR-CHECK-14, D-33): a page in English and German, or a repository default plus the
 * user's languages. A word is correct when any speller accepts it (and then nothing is suggested); suggestions are
 * merged rank by rank (round-robin, duplicates removed), except that suggestions differing from the word only by
 * letter case come first, whichever speller made them (`haus` in English + German: `Haus` before `house`).
 */
import type { Speller } from './speller';
import type { SuggestOptions } from './suggest';
import { DEFAULT_MAX_SUGGESTIONS } from './suggest';

export function createSpellerSet(spellers: readonly Speller[]): Speller {
  if (spellers.length === 1) return spellers[0]!;
  const list = [...spellers];
  const wordChars = [...new Set(list.flatMap((s) => Array.from(s.wordChars)))].join('');
  const breakPatterns = [...new Set(list.flatMap((s) => s.breakPatterns))];
  const check = (word: string) => list.some((s) => s.check(word));
  return {
    lang: list.map((s) => s.lang).join('+'),
    wordChars,
    breakPatterns,
    check,
    suggest(word: string, o?: SuggestOptions): string[] {
      const max = Math.max(0, Math.floor(o?.max ?? DEFAULT_MAX_SUGGESTIONS));
      if (max === 0 || check(word)) return [];
      const per = list.map((s) => s.suggest(word, o));
      const out: string[] = [];
      const seen = new Set<string>();
      const lower = word.toLowerCase();
      for (const caseOnly of [true, false]) {
        for (let rank = 0; out.length < max && per.some((p) => rank < p.length); rank++) {
          for (const p of per) {
            const s = p[rank];
            if (s === undefined || seen.has(s) || out.length >= max || (s.toLowerCase() === lower) !== caseOnly) continue;
            seen.add(s);
            out.push(s);
          }
        }
      }
      return out;
    },
    add(word: string, o?: { readonly model?: string }): void {
      for (const s of list) s.add(word, o);
    },
    remove(word: string): void {
      for (const s of list) s.remove(word);
    },
    isForbidden(word: string): boolean {
      return !check(word) && list.some((s) => s.isForbidden(word));
    },
    forcedCase(word: string): string | null {
      if (check(word)) return null;
      const found = new Set<string>();
      for (const s of list) {
        const f = s.forcedCase(word);
        if (f !== null) found.add(f);
      }
      return found.size === 1 ? [...found][0]! : null;
    },
  };
}
