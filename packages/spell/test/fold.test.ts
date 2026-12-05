import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpeller, decodeDictionary, DICTIONARY_CATALOGUE, dictionaryFor } from '../src/index';
import { foldLatinDiacritics } from '../src/fold';
import type { HunspellSpeller } from '../src/speller';
import { mini, realSpeller, requireDictionaries, wrongVerdicts } from './helpers';
import { readDictionary } from '../scripts/dictionaries.mjs';

/**
 * Diacritic folding (FR-CHECK-12, D-33): the SCOWL-based English dictionaries spell loanwords without accents (`cafe`,
 * `naive`, `resume`), so English accepts a word whose Latin diacritics fold to a dictionary word. German and the other
 * languages never fold: their accents are spelling (`Haustür`, not `Haustuer`).
 */

/** Combining marks by code point (no invisible characters in the source). */
const ACUTE = String.fromCodePoint(0x301);
const DIAERESIS = String.fromCodePoint(0x308);
const DOT_BELOW = String.fromCodePoint(0x323);
const CIRCUMFLEX = String.fromCodePoint(0x302);
/** A combining mark outside U+0300–U+036F (Combining Diacritical Marks for Symbols). */
const VECTOR_ARROW = String.fromCodePoint(0x20d7);

const isAsciiText = (s: string) => Array.from(s).every((c) => c.charCodeAt(0) < 0x80);
const isFoldedMark = (c: string) => c.charCodeAt(0) >= 0x300 && c.charCodeAt(0) <= 0x36f;
const isMark = (c: string) => /^\p{M}$/u.test(c);

/** An ASCII letter that carries a mark U+0300–U+036F among its combining marks: what folding removes. */
function latinWithMark(s: string): boolean {
  let latin = false;
  for (const c of s.normalize('NFD')) {
    if (isFoldedMark(c) && latin) return true;
    if (!isMark(c)) latin = /^[A-Za-z]$/.test(c);
  }
  return false;
}

/** `foldLatinDiacritics` of every word (readable failures: the whole table). */
const foldAll = (words: readonly string[]) => Object.fromEntries(words.map((w) => [w, foldLatinDiacritics(w)]));

/** The same verdict for every word (for `wrongVerdicts`). */
const all = (words: readonly string[], verdict: boolean) => Object.fromEntries(words.map((w) => [w, verdict]));

describe('foldLatinDiacritics', () => {
  it('removes the combining marks of Latin letters (NFD, U+0300–U+036F) and recomposes', () => {
    const cases: Record<string, string> = {
      café: 'cafe',
      naïve: 'naive',
      résumé: 'resume',
      fiancée: 'fiancee',
      déjà: 'deja',
      Zoë: 'Zoe',
      façade: 'facade',
      DÉJÀ: 'DEJA',
      'Café-Bar': 'Cafe-Bar',
      smörgåsbord: 'smorgasbord',
      // Already decomposed input, and a letter with two marks.
      [`cafe${ACUTE}`]: 'cafe',
      [`e${DOT_BELOW}${CIRCUMFLEX}`]: 'e',
      // A mark without a precomposed letter, and one after a mark of another block (which stays).
      [`q${ACUTE}`]: 'q',
      [`a${VECTOR_ARROW}${ACUTE}`]: `a${VECTOR_ARROW}`,
    };
    expect(foldAll(Object.keys(cases))).toEqual(cases);
  });

  it('never folds ß, æ, ø, œ (no canonical decomposition), marks on them, or non-Latin letters', () => {
    const unchanged = ['Straße', 'æsthetic', 'Ærø', 'œuvre', 'Øresund', 'ł', 'đ', 'ǿ', 'ǣ', 'ά', 'ё', 'cafe', '', "don't", `ø${ACUTE}`];
    expect(foldAll(unchanged)).toEqual(Object.fromEntries(unchanged.map((w) => [w, null])));
    // Only the Latin letters with diacritics change.
    expect(foldAll(['Straßencafé', 'œuvré', 'łódź'])).toEqual({ Straßencafé: 'Straßencafe', œuvré: 'œuvre', łódź: 'łodz' });
  });

  it('property: folds exactly the Latin letters with marks, into NFC, keeping every base character, once', () => {
    const unit = fc.constantFrom(
      'a',
      'Z',
      'é',
      'É',
      'ï',
      'ç',
      'ñ',
      'å',
      ACUTE,
      DIAERESIS,
      VECTOR_ARROW,
      'ß',
      'æ',
      'ø',
      'œ',
      'ά',
      'я',
      '-',
      "'",
      '’',
      '1',
      '😀',
    );
    const bases = (s: string) =>
      Array.from(s.normalize('NFD'))
        .filter((c) => !isMark(c))
        .join('');
    const run = fc.check(
      fc.property(fc.string({ unit, maxLength: 24 }), (word) => {
        const folded = foldLatinDiacritics(word);
        if (folded === null) return !latinWithMark(word);
        return (
          latinWithMark(word) &&
          folded === folded.normalize('NFC') &&
          foldLatinDiacritics(folded) === null &&
          !latinWithMark(folded) &&
          bases(folded) === bases(word)
        );
      }),
      { numRuns: 500 },
    );
    expect(run.counterexample).toBeNull();
  });
});

describe('the catalogue flag', () => {
  it('is set for the four English dictionaries only', () => {
    expect(DICTIONARY_CATALOGUE.filter((d) => d.foldDiacritics).map((d) => d.lang)).toEqual(['en-US', 'en-GB', 'en-AU', 'en-CA']);
    expect(dictionaryFor('en')?.foldDiacritics).toBe(true);
    expect(dictionaryFor('de-DE')?.foldDiacritics).toBeUndefined();
    expect(dictionaryFor('fr')?.foldDiacritics).toBeUndefined();
  });

  it('is the default of createSpeller; the option overrides it', () => {
    const dic = ['cafe', 'resume'];
    expect(mini('', dic, 'en-US').foldDiacritics).toBe(true);
    expect(mini('', dic, 'en-US').check('café')).toBe(true);
    expect(mini('', dic, 'en').check('résumé')).toBe(true);
    expect(['de-DE', 'fr', 'xx'].filter((lang) => mini('', dic, lang).check('café'))).toEqual([]);
    const data = { aff: '', dic: `${dic.length}\n${dic.join('\n')}\n` };
    expect(createSpeller(data, { lang: 'en-US', foldDiacritics: false }).check('café')).toBe(false);
    expect(createSpeller(data, { lang: 'de-DE', foldDiacritics: true }).check('café')).toBe(true);
  });

  it('folds only when the exact word is not correct, and never into a forbidden word', () => {
    const sp = mini('FORBIDDENWORD !', ['café', 'naive/!', 'resume']);
    expect(wrongVerdicts(sp, { café: true, cafe: false, naïve: false, résumé: true, RÉSUMÉ: true })).toEqual([]);
    expect(sp.isForbidden('naïve')).toBe(false);
    expect(sp.isForbidden('résumé')).toBe(false);
  });
});

describe('real dictionaries', () => {
  let en: HunspellSpeller;
  let gb: HunspellSpeller;
  let de: HunspellSpeller;
  let enExact: HunspellSpeller;
  beforeAll(async () => {
    await requireDictionaries(['en-US', 'en-GB', 'de-DE']);
    en = await realSpeller('en-US');
    gb = await realSpeller('en-GB');
    de = await realSpeller('de-DE');
    const { aff, dic } = await readDictionary('en-US');
    enExact = createSpeller(decodeDictionary(aff, dic), { lang: 'en-US', foldDiacritics: false }) as HunspellSpeller;
  }, 120_000);

  it('English accepts loanwords with their accents, in every case class', () => {
    const words = [
      'café',
      'naïve',
      'résumé',
      'fiancée',
      'Zoë',
      'façade',
      'naïveté',
      'crème',
      'fête',
      'éclair',
      'cliché',
      'protégé',
      'émigré',
      'séance',
      'soirée',
    ];
    expect(wrongVerdicts(enExact, all(words, false))).toEqual([]);
    expect(wrongVerdicts(en, all(words, true))).toEqual([]);
    expect(wrongVerdicts(gb, all(words, true))).toEqual([]);
    expect(wrongVerdicts(en, all(['Café', 'CAFÉ', 'Naïve', 'RÉSUMÉ', 'cafés', 'résumés', 'clichéd', 'smörgåsbord'], true))).toEqual([]);
    // The case rules still apply to the folded word: a proper name stays capitalised.
    expect(en.check('zoë')).toBe(false);
  });

  it('English still reports misspellings: when the folded word is not a word, and letters that never fold', () => {
    // The rule: fold, and accept only when the folded word is a dictionary word.
    expect(wrongVerdicts(en, all(['recéve', 'cafféé', 'résumèz', 'Straße', 'œuvre', 'smørgåsbord'], false))).toEqual([]);
    // `deja` is not in the English dictionaries at all: "déjà" stays reported (add it to the project dictionary).
    expect(en.check('déjà')).toBe(false);
    // A misplaced accent on a correct word is accepted: the dictionaries cannot tell which accented spellings are
    // English (they list none), and an accent typed by mistake is rare while flagging every "café" is not.
    expect(en.check('recéive')).toBe(true);
  });

  it('German never folds: umlauts and accents are spelling', () => {
    expect(de.foldDiacritics).toBe(false);
    expect(wrongVerdicts(de, { Haustür: true, Haustuer: false })).toEqual([]);
    const accented = ['Hàus', 'Bâll', 'Wássér', 'schôn'];
    expect(accented.filter((w) => foldLatinDiacritics(w) === null)).toEqual([]);
    expect(wrongVerdicts(de, all(accented, false))).toEqual([]);
  });

  it('suggestions are unaffected: the dictionary spellings, the same lists with and without folding', () => {
    // Correct words (folded ones too) get none, as `check` says.
    const correct = ['café', 'naïve', 'fiancéé', 'naïvé'];
    expect(Object.fromEntries(correct.map((w) => [w, en.suggest(w)]))).toEqual(Object.fromEntries(correct.map((w) => [w, []])));
    const misspelled = ['recéve', 'cafféé', 'teh', 'pipline', 'résumèz', 'Straße'];
    const lists = Object.fromEntries(misspelled.map((w) => [w, en.suggest(w)]));
    expect(lists).toEqual(Object.fromEntries(misspelled.map((w) => [w, enExact.suggest(w)])));
    expect(
      Object.values(lists)
        .flat()
        .filter((s) => !isAsciiText(s)),
    ).toEqual([]);
    expect(lists['recéve']).toContain('receive');
  });
});
