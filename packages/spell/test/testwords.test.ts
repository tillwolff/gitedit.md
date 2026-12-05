import { beforeAll, describe, expect, it } from 'vitest';
import testwords from './fixtures/testwords.json';
import { realSpeller, requireDictionaries, type Speller } from './helpers';

/**
 * FR-CHECK-12: the 215 golden verdicts of `fixtures/testwords.json` (Hunspell 1.7 semantics for the pinned wooorm
 * dictionaries: 100 English, 100 German, 15 regional cases checked against every listed dictionary).
 */

interface Item {
  readonly word: string;
  readonly expected: boolean | Record<string, boolean>;
  readonly why?: string;
}

const LANG: Record<string, string> = { en: 'en-US', 'en-gb': 'en-GB', de: 'de-DE', 'de-at': 'de-AT', 'de-ch': 'de-CH' };
const spellers = new Map<string, Speller>();

beforeAll(async () => {
  await requireDictionaries(Object.values(LANG));
  for (const [key, lang] of Object.entries(LANG)) spellers.set(key, await realSpeller(lang));
}, 120_000);

const groups: [string, string, readonly Item[]][] = [
  ['en', 'correct', testwords.en.correct],
  ['en', 'misspelled', testwords.en.misspelled],
  ['de', 'correct', testwords.de.correct],
  ['de', 'misspelled', testwords.de.misspelled],
];

describe('testwords.json verdicts (FR-CHECK-12)', () => {
  it('has all 215 verdicts', () => {
    expect(groups.reduce((n, [, , items]) => n + items.length, 0) + testwords.regional.length).toBe(215);
  });

  for (const [dict, kind, items] of groups) {
    it(`${dict} ${kind} (${items.length})`, () => {
      const sp = spellers.get(dict)!;
      const wrong = items.filter((t) => sp.check(t.word) !== t.expected).map((t) => `${t.word} (expected ${String(t.expected)}${t.why ? `: ${t.why}` : ''})`);
      expect(wrong).toEqual([]);
    });
  }

  it(`regional (${testwords.regional.length} words, every listed dictionary)`, () => {
    const wrong: string[] = [];
    let verdicts = 0;
    for (const t of testwords.regional as unknown as readonly Item[]) {
      for (const [dict, expected] of Object.entries(t.expected as Record<string, boolean>)) {
        verdicts++;
        if (spellers.get(dict)!.check(t.word) !== expected) wrong.push(`${t.word} in ${dict} (expected ${String(expected)})`);
      }
    }
    expect(wrong).toEqual([]);
    expect(verdicts).toBeGreaterThan(30);
  });

  it('forbidden German roots are reported as forbidden', () => {
    const de = spellers.get('de')!;
    const forbidden = ['Arbeitsgeber', 'Standart', 'Wiederspruch', 'Endgeld', 'Atomsphäre'];
    expect(forbidden.filter((w) => !de.isForbidden(w))).toEqual([]);
    expect(['Haustuer', 'Rythmus', 'Haus'].filter((w) => de.isForbidden(w))).toEqual([]);
  });
});
