import { describe, expect, it } from 'vitest';
import { ALLCAP, Casing, HUHCAP, HUHINITCAP, INITCAP, NOCAP } from '../src/casing';
import { isNumber } from '../src/checker';
import { MAX_WORD_LENGTH } from '../src/index';
import { mini, wrongVerdicts } from './helpers';

/** FR-CHECK-12 / D-33: Hunspell `spell()` outside affixes and compounds (hand-written mini fixtures). */

describe('casing', () => {
  const c = new Casing(false);
  const tr = new Casing(true);

  it('classifies capitalisation like Hunspell', () => {
    expect(c.capType('hello')).toBe(NOCAP);
    expect(c.capType('Hello')).toBe(INITCAP);
    expect(c.capType('HELLO')).toBe(ALLCAP);
    expect(c.capType('iPhone')).toBe(HUHCAP);
    expect(c.capType('JavaScript')).toBe(HUHINITCAP);
    expect(c.capType('STRAßE')).toBe(ALLCAP); // ß is case-neutral
    expect(c.capType('ÖL')).toBe(ALLCAP);
    expect(c.capType('Öl')).toBe(INITCAP);
    expect(c.capType("CIA'S")).toBe(ALLCAP);
    expect(c.capType('1st')).toBe(NOCAP);
  });

  it('never turns ß into SS and keeps one-to-one mappings', () => {
    expect(c.upper('straße')).toBe('STRAßE');
    expect(c.lower('STRAßE')).toBe('straße');
    expect(c.lower('İSTANBUL')).toBe('istanbul');
    expect(c.initCap('ßa')).toBe('ßa');
    expect(c.upper('ǆ')).toBe('Ǆ');
  });

  it('uses Turkic dotted and dotless i for tr / az', () => {
    expect(tr.lower('ISLAK')).toBe('ıslak');
    expect(tr.upper('istanbul')).toBe('İSTANBUL');
    expect(tr.initCap('istanbul')).toBe('İstanbul');
    expect(c.lower('ISLAK')).toBe('islak');
  });
});

describe('spell(): case classes', () => {
  const sp = mini("SFX M Y 1\nSFX M 0 's .", ['Paris', 'hello', 'iPhone/M', 'NASA', 'ABC/M', 'OpenOffice.org']);

  it('lowercase never matches a capitalised entry; Initcap and ALLCAP fall back', () => {
    expect(wrongVerdicts(sp, { paris: false, Paris: true, PARIS: true, hello: true, Hello: true, HELLO: true, hELLO: false, HeLLo: false })).toEqual([]);
  });

  it('mixed-case words: hidden all-caps homonyms', () => {
    expect(
      wrongVerdicts(sp, {
        iPhone: true,
        IPHONE: true,
        Iphone: false,
        iphone: false,
        "iPhone's": true,
        "IPHONE'S": true,
        NASA: true,
        Nasa: false, // no flags: no hidden homonym
        nasa: false,
        ABC: true,
        "ABC'S": true, // flagged all-caps word: hidden homonym with its flags
        Abc: false,
        'OPENOFFICE.ORG': true,
        'Openoffice.org': false,
      }),
    ).toEqual([]);
  });

  it('a real entry replaces a hidden homonym of the same spelling', () => {
    const s = mini("SFX M Y 1\nSFX M 0 's .", ['ABC/M', 'Abc']);
    expect(wrongVerdicts(s, { Abc: true, ABC: true, "ABC'S": false })).toEqual([]);
  });

  it('KEEPCASE, also with CHECKSHARPS', () => {
    const s = mini('KEEPCASE K', ['foo/K', 'Bar/K']);
    expect(wrongVerdicts(s, { foo: true, Foo: false, FOO: false, Bar: true, BAR: false, bar: false })).toEqual([]);
    const de = mini('KEEPCASE K\nCHECKSHARPS', ['straße/K', 'foo/K']);
    expect(wrongVerdicts(de, { straße: true, Straße: true, STRASSE: true, Foo: false })).toEqual([]);
  });

  it('CHECKSHARPS: SS in all-caps words may stand for ß', () => {
    const dic = ['Straße', 'groß', 'Masse', 'Maße'];
    expect(
      wrongVerdicts(mini('CHECKSHARPS', dic), {
        STRASSE: true,
        STRAßE: true,
        Strasse: false,
        strasse: false,
        GROSS: true,
        GROß: true,
        Gross: false,
        MASSE: true,
        MAßE: true,
      }),
    ).toEqual([]);
    expect(wrongVerdicts(mini('', dic), { STRASSE: false, STRAßE: true })).toEqual([]);
  });

  it('Turkic casing from LANG or the speller language', () => {
    const dic = ['ıslak', 'İstanbul'];
    for (const s of [mini('LANG tr_TR', dic, 'en'), mini('', dic, 'tr-TR')]) {
      expect(wrongVerdicts(s, { ISLAK: true, ıslak: true, İSTANBUL: true, İstanbul: true, Islak: true })).toEqual([]);
    }
    expect(wrongVerdicts(mini('', dic, 'en'), { ISLAK: false, İstanbul: true })).toEqual([]);
  });

  it("all-caps words with an apostrophe (SANT'ELIA -> Sant'Elia)", () => {
    const s = mini('', ["dell'Arte", "Sant'Elia"]);
    expect(wrongVerdicts(s, { "DELL'ARTE": true, "SANT'ELIA": true, "Dell'arte": false })).toEqual([]);
  });

  it('a forbidden capitalisation stops the lowercase fallback (Dutch Ijs/F)', () => {
    const s = mini('FORBIDDENWORD F', ['ijs', 'Ijs/F', 'IJs']);
    expect(wrongVerdicts(s, { ijs: true, IJs: true, Ijs: false })).toEqual([]);
  });
});

describe('spell(): BREAK, ICONV, IGNORE, abbreviations, numbers, WARN', () => {
  it('default BREAK (-, ^-, -$)', () => {
    const s = mini('', ['well', 'known', 'a']);
    expect(wrongVerdicts(s, { 'well-known': true, '-known': true, 'well-': true, 'well-knwn': false, 'Well-Known': true })).toEqual([]);
    expect(s.breakPatterns).toEqual(['-', '^-', '-$']);
  });

  it('keeps the Hunspell quirk: all-caps words are recased to Initcap before breaking', () => {
    const s = mini('BREAK 1\nBREAK -', ['US', 'Wirtschaft']);
    expect(wrongVerdicts(s, { 'US-Wirtschaft': true, 'US-WIRTSCHAFT': false, WIRTSCHAFT: true })).toEqual([]);
  });

  it('gives up at 10 break points', () => {
    const s = mini('', ['a']);
    expect(s.check(Array(10).fill('a').join('-'))).toBe(true); // 9 break points
    expect(s.check(Array(11).fill('a').join('-'))).toBe(false); // 10 break points
  });

  it('custom BREAK patterns and BREAK 0', () => {
    const s = mini('BREAK 2\nBREAK -\nBREAK .', ['foo', 'bar']);
    expect(wrongVerdicts(s, { 'foo.bar': true, 'foo-bar': true, '-foo': false })).toEqual([]);
    expect(mini('BREAK 0', ['foo', 'bar']).check('foo-bar')).toBe(false);
    const anchored = mini("BREAK 1\nBREAK ^'", ['tis']);
    expect(wrongVerdicts(anchored, { "'tis": true, "t'is": false })).toEqual([]);
  });

  it('ICONV (longest match, typographic characters)', () => {
    const s = mini("ICONV 3\nICONV ’ '\nICONV ﬁ fi\nICONV ﬃ ffi", ["don't", 'first', 'office']);
    expect(wrongVerdicts(s, { 'don’t': true, ﬁrst: true, oﬃce: true, "don't": true })).toEqual([]);
  });

  it('IGNORE removes characters from the dictionary and the input', () => {
    const s = mini('IGNORE ́\nSFX S Y 1\nSFX S 0 ́s .', ['ма́ма/S']);
    expect(wrongVerdicts(s, { мама: true, ма́ма: true, мама́s: true, мамаs: true })).toEqual([]);
  });

  it('trailing dots: abbreviations with and without a dot entry', () => {
    const s = mini('', ['usw.', 'Dr', 'etc']);
    expect(wrongVerdicts(s, { 'usw.': true, usw: false, 'Dr.': true, Dr: true, 'etc.': true, 'Usw.': true, 'USW.': true, '...': false, '.': false })).toEqual(
      [],
    );
  });

  it('numbers', () => {
    expect(['1,234.56', '2024-10-11', '5', '3.14'].every(isNumber)).toBe(true);
    expect(['-5', '1..2', '12a', '1-', ''].some(isNumber)).toBe(false);
    expect(wrongVerdicts(mini('', []), { '1,234.56': true, '5.': true, '12a': false })).toEqual([]);
  });

  it('WARN and FORBIDWARN', () => {
    expect(mini('WARN W', ['foo/W']).check('foo')).toBe(true);
    expect(mini('WARN W\nFORBIDWARN', ['foo/W']).check('foo')).toBe(false);
  });

  it(`rejects words longer than ${MAX_WORD_LENGTH} characters`, () => {
    const s = mini('COMPOUNDFLAG X', ['aaaaa/X']);
    expect(s.check('aaaaa'.repeat(20))).toBe(true);
    expect(s.check('aaaaa'.repeat(21))).toBe(false);
  });

  it('normalises input: NFC, soft hyphens, typographic apostrophes without ICONV', () => {
    const s = mini('', ['café', "don't"]);
    expect(wrongVerdicts(s, { café: true, 'ca­fé': true, 'don’t': true, 'don`t': false, '': false })).toEqual([]);
  });
});
