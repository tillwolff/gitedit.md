import { describe, expect, it, vi } from 'vitest';
import { createSpellerSet, QUICK_SUGGEST_OPTIONS } from '../src/index';
import { INITCAP, NOCAP } from '../src/casing';
import { CompoundFilter } from '../src/suggest-check';
import { doubledTwoChars, extraChar, forgottenChar, keyboardChars, longSwapChars, mapRelated, movedChar, swapChars, wrongChar } from '../src/suggest-edits';
import { commonPositions, lcsLength, leftCommon, ngram, NGRAM_ANY_MISMATCH, NGRAM_LONGER_WORSE, NGRAM_WEIGHTED, ngramSuggest } from '../src/suggest-ngram';
import { koelnerPhonetik, metaphone, phoneticKeyFor } from '../src/suggest-phonetic';
import { buildRankModel, COST, firstLetterCost, QWERTY_KEY, QWERTZ_KEY, weightedDistance } from '../src/suggest-rank';
import { mini } from './helpers';

/**
 * Suggestions (FR-CHECK-12, D-33): Hunspell 1.7's edit phases, the n-gram phase and the final ranking, on hand-written
 * mini dictionaries (one per directive or phase). The real dictionaries are covered by `suggest-real.test.ts`.
 */

const all = (gen: (emit: (c: string) => boolean) => unknown): string[] => {
  const out: string[] = [];
  gen((c) => (out.push(c), true));
  return out;
};
const cps = (s: string) => Array.from(s);

describe('edit generators (Hunspell order)', () => {
  it('swapped neighbours, plus two swaps for words of 4 and 5 letters', () => {
    expect(all((e) => swapChars(cps('abc'), e))).toEqual(['bac', 'acb']);
    expect(all((e) => swapChars(cps('ahev'), e))).toEqual(['haev', 'aehv', 'ahve', 'have']);
    expect(all((e) => swapChars(cps('owudl'), e))).toEqual(['woudl', 'ouwdl', 'owdul', 'owuld', 'would', 'ouwld']);
  });

  it('long swaps 2 to 4 apart, both orders', () => {
    expect(all((e) => longSwapChars(cps('abcd'), e))).toEqual(['cbad', 'dbca', 'adcb', 'cbad', 'dbca', 'adcb']);
  });

  it('keyboard neighbours and uppercase letters; a letter listed twice has both neighbourhoods', () => {
    const up = (c: string) => c.toUpperCase();
    expect(all((e) => keyboardChars(cps('s'), cps('asd|qsw'), up, e))).toEqual(['S', 'a', 'd', 'q', 'w']);
    expect(all((e) => keyboardChars(cps('a'), cps('a|b'), up, e))).toEqual(['A']);
  });

  it('extra letter (from the end), forgotten TRY letter (from the end), wrong TRY letter (from the end)', () => {
    expect(all((e) => extraChar(cps('abc'), e))).toEqual(['ab', 'ac', 'bc']);
    expect(all((e) => forgottenChar(cps('ab'), cps('xy'), e))).toEqual(['abx', 'axb', 'xab', 'aby', 'ayb', 'yab']);
    expect(all((e) => wrongChar(cps('ab'), cps('bx'), e))).toEqual(['bb', 'ax', 'xb']);
  });

  it('moved letter 2 to 4 places, right then left', () => {
    expect(all((e) => movedChar(cps('abcd'), e))).toEqual(['bcad', 'bcda', 'acdb', 'adbc', 'dabc', 'cabd']);
  });

  it('doubled pair of letters', () => {
    expect(all((e) => doubledTwoChars(cps('vacacation'), e))).toEqual(['vacation']);
    expect(all((e) => doubledTwoChars(cps('abab'), e))).toEqual([]);
  });

  it('MAP: every combination of related characters, including parenthesised strings, bounded', () => {
    expect(all((e) => mapRelated('ab', [['a', 'á']], 100, e))).toEqual(['ab', 'áb']);
    expect(all((e) => mapRelated('strasse', [['ß', 'ss']], 100, e))).toEqual(['straße', 'strasse']);
    expect(all((e) => mapRelated('aaaa', [['a', 'á', 'à']], 5, e))).toHaveLength(5);
  });

  it('every generator stops when emit returns false', () => {
    for (const gen of [
      (e: (c: string) => boolean) => swapChars(cps('abcd'), e),
      (e: (c: string) => boolean) => longSwapChars(cps('abcde'), e),
      (e: (c: string) => boolean) => keyboardChars(cps('abc'), cps(QWERTY_KEY), (c) => c.toUpperCase(), e),
      (e: (c: string) => boolean) => extraChar(cps('abc'), e),
      (e: (c: string) => boolean) => forgottenChar(cps('abc'), cps('xyz'), e),
      (e: (c: string) => boolean) => movedChar(cps('abcde'), e),
      (e: (c: string) => boolean) => wrongChar(cps('abc'), cps('xyz'), e),
      (e: (c: string) => boolean) => doubledTwoChars(cps('ababab'), e),
      (e: (c: string) => boolean) => mapRelated('aa', [['a', 'b']], 100, e),
    ]) {
      let n = 0;
      expect(
        gen(() => {
          n++;
          return false;
        }),
      ).toBe(false);
      expect(n).toBe(1);
    }
  });
});

describe('n-gram helpers (Hunspell ngram, lcslen, leftcommonsubstring, commoncharacterpositions)', () => {
  it('scores shared n-grams with Hunspell options', () => {
    expect(ngram(3, cps('abc'), cps('abc'), NGRAM_LONGER_WORSE)).toBe(3 + 2 + 1);
    expect(ngram(3, cps('abc'), cps('xyz'), NGRAM_LONGER_WORSE)).toBe(0);
    // longer dictionary words are penalised beyond two extra letters
    expect(ngram(1, cps('ab'), cps('abxxxx'), NGRAM_LONGER_WORSE)).toBe(2 - 2);
    expect(ngram(1, cps('abxxxx'), cps('ab'), NGRAM_ANY_MISMATCH)).toBe(2 - 2);
    // weighted: misses cost, misses at either end twice
    expect(ngram(2, cps('abc'), cps('abd'), NGRAM_ANY_MISMATCH | NGRAM_WEIGHTED)).toBe(2 - 2 + 1 - 2);
    expect(ngram(3, cps('abc'), [], NGRAM_LONGER_WORSE)).toBe(0);
  });

  it('LCS, common start (dictionary capital allowed), equal positions and swaps', () => {
    const casing = mini('', ['x']).checker.casing;
    expect(lcsLength(cps('dissapear'), cps('disappear'))).toBe(8);
    expect(lcsLength([], cps('abc'))).toBe(0);
    expect(leftCommon(cps('haus'), cps('Haus'), casing)).toBe(4);
    expect(leftCommon(cps('Haus'), cps('haus'), casing)).toBe(0);
    expect(leftCommon(cps('xa'), cps('ya'), casing)).toBe(0);
    expect(commonPositions(cps('abcd'), cps('abdc'), casing)).toEqual({ num: 2, swap: true });
    expect(commonPositions(cps('abcd'), cps('Abxy'), casing)).toEqual({ num: 2, swap: false });
  });
});

describe('ranking model', () => {
  const model = buildRankModel(
    QWERTY_KEY,
    true,
    [
      { pattern: 'f', out: ['ph', '', '', ''] },
      { pattern: 'alot', out: ['', '', '', 'a lot'] },
    ],
    (s) => s.toLowerCase(),
  );
  const d = (a: string, b: string) =>
    weightedDistance(
      model,
      cps(a).map((c) => c.codePointAt(0)!),
      cps(b).map((c) => c.codePointAt(0)!),
    );
  const cp = (s: string) => cps(s).map((c) => c.codePointAt(0)!);

  it('costs of the edit kinds', () => {
    expect(d('word', 'word')).toBe(0);
    expect(d('teh', 'the')).toBe(COST.transpose);
    expect(d('untill', 'until')).toBe(COST.indelDoubled);
    expect(d('wich', 'which')).toBe(COST.indelH);
    expect(d('belive', 'believe')).toBe(COST.indelVowel);
    expect(d('fone', 'phone')).toBe(COST.confusion);
    expect(d('alot', 'a lot')).toBe(COST.confusionSpecific);
    expect(d('qorld', 'world')).toBe(COST.substituteNearKey); // q and w are neighbours
    expect(d('seperate', 'separate')).toBe(COST.substituteVowel);
    expect(d('cafe', 'café')).toBe(COST.substituteDiacritic);
    expect(d('dont', "don't")).toBe(COST.insertApostrophe);
    expect(d('repsonse', 'repsonsex')).toBe(COST.insert);
    expect(d('repsonsex', 'repsonse')).toBe(COST.indel);
    expect(d('aswell', 'as well')).toBe(COST.insertSpace);
    expect(d('happend', 'h append')).toBe(COST.insertSpace + COST.singleLetterWord);
  });

  it('staggered rows: vertical neighbours only for the built-in keyboards', () => {
    expect(model.near.get(0x66)?.has(0x74)).toBe(true); // f under t
    const flat = buildRankModel('qwertyuiop|asdfghjkl|zxcvbnm', false, [], (s) => s);
    expect(flat.near.get(0x66)?.has(0x74)).toBe(false);
    expect(flat.near.get(0x66)?.has(0x67)).toBe(true);
  });

  it('first-letter changes cost extra, except swaps, diacritics, sound-alikes and confusions', () => {
    expect(firstLetterCost(model, cp('rich'), cp('wich'))).toBe(COST.firstLetter);
    expect(firstLetterCost(model, cp('hte'), cp('the'))).toBe(0);
    expect(firstLetterCost(model, cp('kat'), cp('cat'))).toBe(0);
    expect(firstLetterCost(model, cp('fone'), cp('phone'))).toBe(0);
    expect(firstLetterCost(model, cp('apfel'), cp('äpfel'))).toBe(0);
  });

  it('German model: linking s and common confusions', () => {
    const de = buildRankModel(QWERTZ_KEY, true, [], (s) => s.toLowerCase(), true);
    const dd = (a: string, b: string) => weightedDistance(de, cp(a), cp(b));
    expect(dd('arbeitplatz', 'arbeitsplatz')).toBe(COST.indelLinkingS);
    expect(dd('packet', 'paket')).toBe(COST.confusion);
    expect(dd('wiederholdt', 'wiederholt')).toBe(COST.confusion);
    expect(de.near.get(0x7a)?.has(0x74)).toBe(true); // QWERTZ: z next to t
  });

  it('is never negative and zero only for equal strings (property)', () => {
    const words = ['receive', 'recieve', 'a lot', 'alot', 'straße', 'strasse', 'ab', 'ba', '', 'x'];
    for (const a of words) for (const b of words) expect(d(a, b) === 0).toBe(a === b);
  });
});

describe('phonetic keys', () => {
  it('Metaphone', () => {
    expect(metaphone('knight')).toBe('NT');
    expect(metaphone('phone')).toBe('FN');
    expect(metaphone('school')).toBe('SKL');
    expect(metaphone('xylophone')).toBe('SLFN');
    expect(metaphone('collegue')).toBe(metaphone('colleague'));
    expect(metaphone('collegue')).not.toBe(metaphone('college'));
    expect(metaphone('')).toBe('');
  });

  it('Kölner Phonetik (published examples)', () => {
    expect(koelnerPhonetik('Müller-Lüdenscheidt')).toBe('65752682');
    expect(koelnerPhonetik('Breschnew')).toBe('17863');
    expect(koelnerPhonetik('Wikipedia')).toBe('3412');
  });

  it('by language', () => {
    expect(phoneticKeyFor('en-GB')).toBe(metaphone);
    expect(phoneticKeyFor('de-CH')).toBe(koelnerPhonetik);
    expect(phoneticKeyFor('fr')).toBeNull();
  });
});

describe('edit phases on mini dictionaries', () => {
  it('REP: anywhere, at the start (^), at the end ($), and multi-word replacements checked word by word', () => {
    const sp = mini('REP 4\nREP f ph\nREP ^w wh\nREP s$ ce\nREP alot a_lot', ['phone', 'white', 'advice', 'a', 'lot', 'swim', 'swhim']);
    expect(sp.suggest('fone')[0]).toBe('phone');
    expect(sp.suggest('wite')[0]).toBe('white');
    expect(sp.suggest('advis')[0]).toBe('advice');
    expect(sp.suggest('alot')[0]).toBe('a lot');
    expect(sp.suggest('swin', { ngram: false })).not.toContain('swhim'); // ^w only at the start
  });

  it('two REP replacements when one finds nothing', () => {
    const sp = mini('REP 2\nREP oe ö\nREP ss ß', ['Größe']);
    expect(sp.suggest('Groesse', QUICK_SUGGEST_OPTIONS)).toEqual(['Größe']);
  });

  it('MAP related characters', () => {
    const sp = mini('MAP 2\nMAP eéè\nMAP ß(ss)', ['café', 'straße']);
    expect(sp.suggest('cafe', QUICK_SUGGEST_OPTIONS)).toEqual(['café']);
    expect(sp.suggest('strasse', QUICK_SUGGEST_OPTIONS)).toEqual(['straße']);
  });

  it('KEY: Hunspell QWERTY default, QWERTZ for German without KEY, the .aff KEY when given', () => {
    const aff = 'SET UTF-8';
    expect(mini(aff, ['zahl'], 'de-DE').suggest('uahl', QUICK_SUGGEST_OPTIONS)).toEqual(['zahl']);
    expect(mini(aff, ['zahl'], 'en-US').suggest('uahl', QUICK_SUGGEST_OPTIONS)).toEqual([]);
    expect(mini(aff, ['yahl'], 'en-US').suggest('uahl', QUICK_SUGGEST_OPTIONS)).toEqual(['yahl']);
    expect(mini('KEY ab|cd', ['zahl'], 'de-DE').suggest('uahl', QUICK_SUGGEST_OPTIONS)).toEqual([]);
    expect(mini('KEY uz', ['zahl'], 'en-US').suggest('uahl', QUICK_SUGGEST_OPTIONS)).toEqual(['zahl']);
    expect(mini(aff, ['x'], 'de-AT').suggestData.key).toBe(QWERTZ_KEY);
    expect(mini(aff, ['x'], 'en-US').suggestData.key).toBe(QWERTY_KEY);
  });

  it('swaps, long swaps, extra / forgotten / wrong / moved letters, doubled pairs', () => {
    const sp = mini('TRY elhoa', ['the', 'have', 'would', 'abcde', 'hello', 'vacation', 'abcdef']);
    const q = (w: string) => sp.suggest(w, QUICK_SUGGEST_OPTIONS);
    expect(q('teh')).toEqual(['the']);
    expect(q('ahev')).toEqual(['have']);
    expect(q('owudl')).toEqual(['would']);
    expect(q('adcbe')).toEqual(['abcde']);
    expect(q('helllo')).toEqual(['hello']);
    expect(q('helo')).toEqual(['hello']);
    expect(q('hallo')).toEqual(['hello']);
    expect(q('bcadef')).toEqual(['abcdef']);
    expect(q('vacacation')).toEqual(['vacation']);
  });

  it('two words (with a dash when TRY has a or -), not with NOSPLITSUGS; dictionary word pairs win alone', () => {
    expect(mini('TRY a', ['the', 'cat']).suggest('thecat', QUICK_SUGGEST_OPTIONS)).toEqual(['the cat', 'the-cat']);
    expect(mini('TRY x', ['the', 'cat']).suggest('thecat', QUICK_SUGGEST_OPTIONS)).toEqual(['the cat']);
    expect(mini('NOSPLITSUGS', ['the', 'cat']).suggest('thecat', QUICK_SUGGEST_OPTIONS)).toEqual([]);
    const pair = mini('TRY ol\nNOSPLITSUGS', ['a', 'lot', 'a lot', 'allot', 'alto']);
    expect(pair.suggest('alot')).toEqual(['a lot']);
  });

  it('compounds of any number of parts; COMPOUNDMIN respected', () => {
    const sp = mini('COMPOUNDFLAG X\nCOMPOUNDMIN 3\nTRY abel', ['foot/X', 'ball/X', 'game/X']);
    expect(sp.suggest('footbal', QUICK_SUGGEST_OPTIONS)).toEqual(['football']);
    expect(sp.suggest('footballgme', QUICK_SUGGEST_OPTIONS)).toEqual(['footballgame']);
    expect(sp.suggest('gamefootbal', QUICK_SUGGEST_OPTIONS)).toEqual(['gamefootball']);
  });

  it('never suggests NOSUGGEST, FORBIDDENWORD, ONLYINCOMPOUND or NEEDAFFIX words', () => {
    const aff = 'NOSUGGEST N\nFORBIDDENWORD F\nONLYINCOMPOUND O\nNEEDAFFIX P\nCOMPOUNDFLAG X\nSFX S Y 1\nSFX S 0 s .\nTRY abdeilnorstu';
    const sp = mini(aff, ['rude/N', 'bad/F', 'tail/OX', 'head/X', 'pseudo/PS']);
    const words = ['rudr', 'rudee', 'badd', 'tial', 'tails', 'pseudp', 'pseudu', 'headtial'];
    const sugs = words.flatMap((w) => sp.suggest(w));
    for (const bad of ['rude', 'bad', 'tail', 'pseudo']) expect(sugs).not.toContain(bad);
    expect(sp.suggest('pseudoz')).toContain('pseudos'); // the affixed form of a NEEDAFFIX root is a word
    expect(sp.suggest('headtial')).toContain('headtail'); // ONLYINCOMPOUND inside a compound is fine
  });

  it('ICONV on the input, OCONV on the output; the typographic apostrophe of the input is kept', () => {
    const sp = mini("ICONV 1\nICONV ’ '\nOCONV 1\nOCONV ' ’\nTRY '", ["don't"]);
    expect(sp.suggest('dont')).toEqual(['don’t']);
    // without ICONV the typographic apostrophe is read as ' (like check) and given back
    const plain = mini("TRY '", ["don't", "doesn't"]);
    expect(plain.suggest('dont')[0]).toBe("don't");
    expect(plain.suggest('dosen’t')[0]).toBe('doesn’t');
  });

  it('keeps the case of the input: capitalised, all caps (ß -> SS with CHECKSHARPS), lowercase', () => {
    const en = mini('TRY eh', ['the', 'hello', 'NASA']);
    expect(en.suggest('Teh')[0]).toBe('The');
    expect(en.suggest('TEH')[0]).toBe('THE');
    expect(en.suggest('teh')[0]).toBe('the');
    const de = mini('CHECKSHARPS\nTRY ßs', ['Straße'], 'de-DE');
    expect(de.suggest('STRASE')[0]).toBe('STRASSE');
    const noSharps = mini('TRY ßs', ['Straße'], 'de-DE');
    expect(noSharps.suggest('STRASE')[0]).toBe('STRAßE');
  });

  it('a lowercase word finds the capitalised dictionary word (German nouns keep their capital)', () => {
    const de = mini('REP 1\nREP ss ß', ['Straße', 'Haus'], 'de-DE');
    expect(de.suggest('strasse')).toEqual(['Straße']);
    expect(de.suggest('haus')).toEqual(['Haus']);
    const en = mini('TRY ie', ['America'], 'en-US');
    expect(en.suggest('amercia', QUICK_SUGGEST_OPTIONS)).toEqual(['America']);
  });

  it('keeps trailing dots, removes duplicates, honours max, nothing for correct words', () => {
    const sp = mini('TRY eh', ['the', 'tee', 'tea', 'ten', 'toe', 'tie']);
    expect(sp.suggest('teh.')[0]).toBe('the.');
    const many = sp.suggest('teh');
    expect(new Set(many).size).toBe(many.length);
    expect(sp.suggest('teh', { max: 2 })).toHaveLength(2);
    expect(sp.suggest('teh', { max: 0 })).toEqual([]);
    expect(sp.suggest('the')).toEqual([]);
    expect(sp.suggest('')).toEqual([]);
    expect(sp.suggest('teh')).toEqual(sp.suggest('teh')); // deterministic
  });

  it('a dashed word gets suggestions for its first misspelled part; also at other one-letter BREAK patterns', () => {
    const sp = mini('WORDCHARS -\nTRY a', ['US', 'Wirtschaft'], 'de-DE');
    expect(sp.suggest('US-Wirtschft')[0]).toBe('US-Wirtschaft');
    const dot = mini('WORDCHARS -.\nBREAK 2\nBREAK -\nBREAK .\nTRY u', ['bzw', 'Abteilung'], 'de-DE');
    expect(dot.suggest('bzw.Abteilng')[0]).toBe('bzw.Abteilung');
    expect(dot.suggest('bzw.Abteilng.')[0]).toBe('bzw.Abteilung.');
  });

  it('truncated-compound forms (-laken) only for input with that hyphen', () => {
    const sp = mini('PFX m Y 1\nPFX m L -l L\nTRY ckl-', ['Laken/m'], 'de-DE');
    expect(sp.check('-laken')).toBe(true);
    expect(sp.suggest('-lacken')).toContain('-laken');
    expect(sp.suggest('llaken').filter((s) => s.startsWith('-'))).toEqual([]);
  });

  it('no truncated-compound part in a two-word suggestion and no doubled dash; they do not block the dash phase', () => {
    // `-fahrer` and `Lkw--fahrer` are correct (truncation prefix, BREAK), but `Lkw -fahrer` is no suggestion
    const sp = mini('PFX m Y 1\nPFX m F -f F\nTRY a-', ['Lkw', 'Fahrer/m', 'E', 'Mail/m'], 'de-DE');
    expect(sp.check('-fahrer') && sp.check('Lkw--fahrer')).toBe(true);
    for (const o of [undefined, QUICK_SUGGEST_OPTIONS]) {
      expect(sp.suggest('Lkw-fahrer', o)).toEqual(['Lkw-Fahrer']);
      // `-mail` (the extra-letter phase) is a truncated form: dropped, and no longer stops the dash phase
      expect(sp.suggest('E-mail', o)[0]).toBe('E-Mail');
      expect(sp.suggest('E-mail', o)).not.toContain('-mail');
    }
    expect(sp.suggest('-fahrerr')).toContain('-fahrer'); // the input has the hyphen there
  });

  it('drops n-gram suggestions that are far from the misspelling', () => {
    const sp = mini('SET UTF-8', ['strahlwassergeschuetzt', 'straßenbahnhaltestelle']);
    expect(sp.suggest('strasenbahnhaltestele')).toEqual(['straßenbahnhaltestelle']);
    expect(mini('SET UTF-8', ['strahlwassergeschuetzt']).suggest('strassenbahnhaltestele')).toEqual([]);
  });

  it('ph: fields act as REP rules (also capitalised for capitalised words) and in the n-gram phase', () => {
    const sp = mini('SET UTF-8', ['Wednesday ph:wensday', 'pretty ph:prity*']);
    expect(sp.suggest('wensday')[0]).toBe('Wednesday');
    expect(sp.suggest('Wensday')[0]).toBe('Wednesday');
    expect(sp.suggest('prity')[0]).toBe('pretty');
  });

  it('FORCEUCASE: the capitalised compound is the only suggestion', () => {
    const sp = mini('FORCEUCASE U\nCOMPOUNDFLAG C', ['foo/C', 'bar/CU']);
    expect(sp.check('foobar')).toBe(false);
    expect(sp.check('Foobar')).toBe(true);
    expect(sp.suggest('foobar')).toEqual(['Foobar']);
  });

  it('mixed case: aNew -> a New; something.The -> something. The (when both are words)', () => {
    const sp = mini('TRY a', ['a', 'new', 'something', 'the']);
    expect(sp.suggest('aNew')).toContain('a New');
    expect(sp.suggest('something.The')[0]).toBe('something. The');
    expect(sp.suggest('somthing.The')).not.toContain('somthing. The');
  });
});

describe('n-gram phase', () => {
  const words = ['tomorrow', 'necessary', 'appear/A', 'happy', 'sorrow', 'borrow', 'morrow'];
  const aff = 'PFX A Y 1\nPFX A 0 dis .\nTRY esianrtolcdugmphbyfvkwz';

  it('finds words two edits away; not in quick mode; MAXNGRAMSUGS 0 turns it off', () => {
    const sp = mini(aff, words);
    expect(sp.suggest('tommorow')[0]).toBe('tomorrow');
    expect(sp.suggest('neccesary')[0]).toBe('necessary');
    expect(sp.suggest('tommorow', QUICK_SUGGEST_OPTIONS)).toEqual([]);
    expect(mini(`${aff}\nMAXNGRAMSUGS 0`, words).suggest('tommorow')).toEqual([]);
  });

  it('scores prefixed forms of roots (dis + appear)', () => {
    expect(mini(aff, words).suggest('dissapear')[0]).toBe('disappear');
  });

  it('stops scanning roots at the deadline (the clock is read every 2048 roots)', () => {
    const filler = Array.from({ length: 3000 }, (_, i) => `zq${i.toString(36)}xj`);
    const sp = mini(aff, [...filler, 'tomorrow']);
    const base = { captype: NOCAP, now: () => 1, german: false, maxSugs: 4, list: [], isWord: () => true };
    const index = sp.suggestData.ngramIndex();
    expect(ngramSuggest(sp, index, 'tommorow', { ...base, deadline: Infinity }).suggestions[0]).toBe('tomorrow');
    expect(ngramSuggest(sp, index, 'tommorow', { ...base, deadline: 0 }).suggestions).not.toContain('tomorrow');
    expect(sp.suggest('tommorow', { timeBudgetMs: 0 })).not.toContain('tomorrow');
  });

  it('builds the n-gram index outside the time budget: the first call scans as many roots as the next ones', () => {
    const filler = Array.from({ length: 3000 }, (_, i) => `zq${i.toString(36)}xj`);
    const sp = mini(aff, [...filler, 'tomorrow']);
    // A fake clock that only moves while the index is built (a cold speller, or the first call after add()/remove()).
    let t = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => t);
    const build = sp.suggestData.ngramIndex.bind(sp.suggestData);
    const index = vi.spyOn(sp.suggestData, 'ngramIndex').mockImplementation(() => {
      t += 1000;
      return build();
    });
    try {
      expect(sp.suggest('tommorow')[0]).toBe('tomorrow');
      expect(index).toHaveBeenCalled();
    } finally {
      index.mockRestore();
      clock.mockRestore();
    }
  });

  it('skips capitalised roots for lowercase input, except in German', () => {
    const base = { now: () => 1, deadline: Infinity, maxSugs: 4, list: [], isWord: () => true };
    const en = mini('SET UTF-8', ['Tomorrowland']);
    expect(ngramSuggest(en, en.suggestData.ngramIndex(), 'tomorowland', { ...base, captype: NOCAP, german: false }).suggestions).toEqual([]);
    expect(ngramSuggest(en, en.suggestData.ngramIndex(), 'tomorowland', { ...base, captype: INITCAP, german: false }).suggestions).toEqual(['Tomorrowland']);
    expect(ngramSuggest(en, en.suggestData.ngramIndex(), 'tomorowland', { ...base, captype: NOCAP, german: true }).suggestions).toEqual(['Tomorrowland']);
  });

  it('runtime words take part after add() and leave after remove()', () => {
    const sp = mini(aff, words);
    expect(sp.suggest('kubernetis')).not.toContain('Kubernetes');
    sp.add('Kubernetes');
    expect(sp.suggest('Kubernetis')[0]).toBe('Kubernetes');
    sp.remove('Kubernetes');
    expect(sp.suggest('Kubernetis')).not.toContain('Kubernetes');
  });
});

describe('compound filter', () => {
  it('accepts every word the compound check accepts (superset property)', () => {
    const sp = mini('COMPOUNDBEGIN B\nCOMPOUNDMIDDLE M\nCOMPOUNDEND E\nCOMPOUNDMIN 2\nSFX s Y 1\nSFX s 0 s/B .', [
      'haus/BMs',
      'tür/E',
      'schlüssel/E',
      'bund/BME',
      'ab/B',
    ]);
    const filter = new CompoundFilter(sp);
    const base = 'haustürschlüsselbund';
    filter.setBase(base);
    const pieces = ['haus', 'tür', 'schlüssel', 'bund', 'ab', 's', 'x', 'häus'];
    const accepted: string[] = [];
    for (const a of pieces)
      for (const b of pieces) for (const c of pieces) if (sp.checker.compounder.check(a + b + c, { v: 0 }, true)) accepted.push(a + b + c);
    expect(accepted.length).toBeGreaterThan(10);
    expect(accepted.filter((w) => !filter.possible(w))).toEqual([]);
  });

  it('suggests compounds with two letters forgotten at a part boundary (F35)', () => {
    const sp = mini('TRY estrangl\nCOMPOUNDBEGIN B\nCOMPOUNDEND E\nCOMPOUNDMIN 2', ['geburts/B', 'rast/B', 'tag/E', 'stätte/E', 'lager/E']);
    // the linking s and the shared t (the boundary after the first forgotten letter)
    expect(sp.suggest('geburtag')).toContain('geburtstag');
    // a part that starts with what the previous one ends with (the boundary before the letters)
    expect(sp.suggest('rastätte')).toContain('raststätte');
    // MAXCPDSUGS 0 turns compound suggestions off, these too
    const off = mini('TRY estrangl\nCOMPOUNDBEGIN B\nCOMPOUNDEND E\nCOMPOUNDMIN 2\nMAXCPDSUGS 0', ['geburts/B', 'rast/B', 'tag/E', 'stätte/E']);
    expect(off.suggest('geburtag')).not.toContain('geburtstag');
    expect(off.suggest('rastätte')).not.toContain('raststätte');
  });

  it('the length bound accepts a form whose prefix strips the start of the suffix append (B11)', () => {
    // root c + suffix 𝔞acdefghij = c𝔞acdefghij; the prefix strips c𝔞 and adds bb: bbacdefghij (long enough to be
    // bounded, and it ends with no suffix append)
    const sp = mini('SFX u Y 1\nSFX u 0 𝔞acdefghij .\nPFX q Y 1\nPFX q c𝔞 bb/u .', ['c/q']);
    expect(sp.checker.affixes.prefixCheck('bbacdefghij', 0, undefined)).not.toBeNull();
    expect(sp.suggestData.partIndex().possible('bbacdefghij')).toBe(true);
    expect(sp.check('bbacdefghij')).toBe(true);
  });
});

describe('several dictionaries', () => {
  const en = mini('TRY a', ['house/S', 'GitHub']);
  const de = mini('TRY a', ['Haus', 'Github'], 'de-DE');
  const set = createSpellerSet([en, de]);

  it('suggestions that differ only by case come first, then rank by rank; nothing for a word one accepts', () => {
    expect(set.suggest('haus')[0]).toBe('Haus');
    expect(set.suggest('haus')).toContain('house');
    expect(set.suggest('house')).toEqual([]);
    expect(set.suggest('Haus')).toEqual([]);
  });
});
