import { describe, expect, it } from 'vitest';
import { ruleMatches } from '../src/compound';
import { Entry } from '../src/dic';
import { mini, wrongVerdicts } from './helpers';

/** FR-CHECK-12 / D-33: Hunspell compounding (hand-written mini fixtures, one per directive). */

describe('compounds', () => {
  it('COMPOUNDFLAG and COMPOUNDMIN (default 3)', () => {
    const sp = mini('COMPOUNDFLAG Y', ['foo/Y', 'bar/Y', 'ab/Y', 'baz']);
    expect(
      wrongVerdicts(sp, {
        foobar: true,
        barfoo: true,
        foobarfoo: true,
        fooab: false, // parts shorter than COMPOUNDMIN
        foobaz: false, // baz has no compound flag
        Foobar: true,
        FOOBAR: true,
        fooBar: false,
      }),
    ).toEqual([]);
    expect(mini('COMPOUNDFLAG Y\nCOMPOUNDMIN 2', ['foo/Y', 'ab/Y']).check('fooab')).toBe(true);
  });

  it('COMPOUNDBEGIN, COMPOUNDMIDDLE, COMPOUNDEND with any number of parts', () => {
    const sp = mini('COMPOUNDBEGIN B\nCOMPOUNDMIDDLE M\nCOMPOUNDEND E', ['haus/B', 'tür/E', 'schloss/BME', 'garten/M']);
    expect(
      wrongVerdicts(sp, {
        haustür: true,
        türhaus: false,
        hausgartentür: true,
        gartentür: false,
        schlossschloss: true,
        hausschlossgartentür: true,
        hausgarten: false,
      }),
    ).toEqual([]);
  });

  it('German style: compound flags carried by affix continuation classes, COMPOUNDPERMITFLAG, ONLYINCOMPOUND, NEEDAFFIX', () => {
    const sp = mini(
      `COMPOUNDBEGIN x
       COMPOUNDMIDDLE y
       COMPOUNDEND z
       COMPOUNDPERMITFLAG c
       ONLYINCOMPOUND o
       NEEDAFFIX h
       COMPOUNDMIN 2
       SFX j Y 2
       SFX j 0 0/xoc .
       SFX j 0 -/cz .
       SFX e Y 1
       SFX e 0 0/yoc .
       SFX P Y 1
       SFX P 0 en .`,
      ['Haus/j', 'haus/ozP', 'Tür/P', 'tür/ozP', 'Arbeits/hj', 'arbeits/he', 'amt/oz'],
      'de-DE',
    );
    expect(
      wrongVerdicts(sp, {
        Haus: true,
        haus: false, // compound-only lowercase tail
        Haustür: true,
        Haustüren: true, // last part through an affix
        HAUSTÜR: true,
        HausTür: false,
        tür: false,
        Tür: true,
        Türen: true,
        Arbeits: false, // NEEDAFFIX pseudo-root; its zero affix is compound-only
        Arbeitsamt: true,
        Hausarbeitsamt: true, // middle part through SFX e
        'Haus-': true, // truncated compound "Haus- und Gartenarbeit"
        Amt: false,
      }),
    ).toEqual([]);
  });

  it('FORBIDDENWORD stops everything: the word, its affixed forms, compounds through a forbidden part', () => {
    const sp = mini(
      `COMPOUNDFLAG X
       FORBIDDENWORD F
       SFX S Y 1
       SFX S 0 s .`,
      ['foo/X', 'bar/XS', 'foobar/FS', 'xxx/X', 'aaa/X', 'bbb/X', 'ccc/X', 'aaabbbccc/F', 'gift/XF', 'foo-bar/F', 'baz'],
    );
    expect(
      wrongVerdicts(sp, {
        foo: true,
        barfoo: true,
        foobar: false, // would compound, but is forbidden as a whole
        foobars: false, // affixed form of a forbidden root (would otherwise be foo + bars)
        Foobar: false,
        FOOBAR: false,
        gift: false,
        giftfoo: false, // forbidden first part
        foogift: false, // forbidden last part stops the whole check
        xxxaaabbb: true,
        aaabbbccc: false,
        xxxaaabbbccc: false, // a forbidden three-part compound inside a longer compound
        'foo-bar': false, // FORBIDDENWORD also stops BREAK
        'baz-foo': true,
      }),
    ).toEqual([]);
    expect(sp.isForbidden('foobar')).toBe(true);
    expect(sp.isForbidden('foobars')).toBe(true);
    expect(sp.isForbidden('FOOBAR')).toBe(true);
    expect(sp.isForbidden('gift')).toBe(true);
    expect(sp.isForbidden('foobaz')).toBe(false);
    expect(sp.isForbidden('foo')).toBe(false);
  });

  it('COMPOUNDFORBIDFLAG on roots (not first or middle) and on suffixes; COMPOUNDPERMITFLAG on suffixes', () => {
    const sp = mini(
      `COMPOUNDFLAG X
       COMPOUNDFORBIDFLAG N
       COMPOUNDPERMITFLAG P
       SFX S Y 2
       SFX S 0 s/P .
       SFX S 0 es/PN .
       SFX T Y 1
       SFX T 0 t .`,
      ['foo/XST', 'bar/XS', 'baz/XN'],
    );
    expect(
      wrongVerdicts(sp, {
        foobar: true,
        bazfoo: false,
        foobaz: true,
        foosbar: true,
        fooesbar: false,
        barfooes: false,
        barfoos: true,
        footbar: false, // suffix without COMPOUNDPERMITFLAG at the beginning
        barfoot: true, // suffixes are allowed at the end
      }),
    ).toEqual([]);
  });

  it('COMPOUNDRULE with *, ? and affixed last parts', () => {
    const sp = mini(
      `COMPOUNDMIN 1
       ONLYINCOMPOUND O
       COMPOUNDRULE 1
       COMPOUNDRULE a*b?c
       SFX S Y 1
       SFX S 0 s .`,
      ['x/a', 'y/b', 'z/cS', 'q/cO'],
    );
    expect(
      wrongVerdicts(sp, {
        xz: true,
        xxyz: true,
        yz: true,
        z: true,
        xyyz: false,
        xy: false,
        zx: false,
        q: false,
        xq: true,
        xzs: true,
        xyq: true,
      }),
    ).toEqual([]);
  });

  it('COMPOUNDRULE with parenthesised long flags', () => {
    const sp = mini('FLAG long\nCOMPOUNDMIN 1\nCOMPOUNDRULE 1\nCOMPOUNDRULE (aa)*(bb)', ['x/aa', 'y/bb']);
    expect(wrongVerdicts(sp, { xxy: true, y: true, xy: true, yx: false, xyy: false })).toEqual([]);
  });

  it('COMPOUNDRULE matching is a regular expression over the parts', () => {
    const e = (...f: string[]) => new Entry(new Set(f.map((c) => c.codePointAt(0)!)));
    const rule = [
      { flag: 'n'.codePointAt(0)!, q: '*' as const },
      { flag: '1'.codePointAt(0)!, q: '' as const },
      { flag: 't'.codePointAt(0)!, q: '' as const },
    ];
    const one = e('n', '1');
    const th = e('t');
    expect(ruleMatches(rule, [one, one, th], 2, true)).toBe(true);
    expect(ruleMatches(rule, [one, th], 1, true)).toBe(true);
    expect(ruleMatches(rule, [one, one], 1, true)).toBe(false);
    expect(ruleMatches(rule, [one, one], 1, false)).toBe(true);
    expect(ruleMatches(rule, [th], 0, false)).toBe(false);
  });

  it('CHECKCOMPOUNDDUP', () => {
    const sp = mini('COMPOUNDFLAG X\nCHECKCOMPOUNDDUP', ['foo/X', 'bar/X']);
    expect(wrongVerdicts(sp, { foofoo: false, foobar: true, foobarfoo: true })).toEqual([]);
  });

  it('CHECKCOMPOUNDREP', () => {
    const dic = ['abc/X', 'cde/X', 'abcde'];
    const aff = 'COMPOUNDFLAG X\nREP 1\nREP cc c';
    expect(mini(aff, dic).check('abccde')).toBe(true);
    expect(mini(`${aff}\nCHECKCOMPOUNDREP`, dic).check('abccde')).toBe(false);
  });

  it('CHECKCOMPOUNDCASE', () => {
    const dic = ['foo/X', 'Bar/X', 'baz/X'];
    expect(wrongVerdicts(mini('COMPOUNDFLAG X', dic), { fooBar: true, foobaz: true })).toEqual([]);
    expect(wrongVerdicts(mini('COMPOUNDFLAG X\nCHECKCOMPOUNDCASE', dic), { fooBar: false, foobaz: true, Barbaz: true })).toEqual([]);
  });

  it('CHECKCOMPOUNDTRIPLE and SIMPLIFIEDTRIPLE', () => {
    const dic = ['glass/X', 'sold/X', 'schiff/X', 'fahrt/X'];
    expect(wrongVerdicts(mini('COMPOUNDFLAG X', dic), { glasssold: true, schifffahrt: true, schiffahrt: false })).toEqual([]);
    expect(wrongVerdicts(mini('COMPOUNDFLAG X\nCHECKCOMPOUNDTRIPLE', dic), { glasssold: false, schifffahrt: false, schiffahrt: false })).toEqual([]);
    expect(
      wrongVerdicts(mini('COMPOUNDFLAG X\nCHECKCOMPOUNDTRIPLE\nSIMPLIFIEDTRIPLE', dic), {
        glasssold: false,
        schifffahrt: false,
        schiffahrt: true,
        glassold: true,
      }),
    ).toEqual([]);
  });

  it('CHECKCOMPOUNDPATTERN with flag conditions and the unmodified-stem pattern', () => {
    const sp = mini(
      `COMPOUNDFLAG X
       CHECKCOMPOUNDPATTERN 2
       CHECKCOMPOUNDPATTERN oo b # comment
       CHECKCOMPOUNDPATTERN 0/Y z`,
      ['foo/X', 'bar/X', 'zap/X', 'ozo/XY', 'dee/X'],
    );
    expect(wrongVerdicts(sp, { foobar: false, deebar: true, foozap: true, ozozap: false, zapozo: true, ozobar: true })).toEqual([]);
  });

  it('FORCEUCASE', () => {
    const sp = mini('COMPOUNDFLAG X\nFORCEUCASE U', ['foo/X', 'bar/XU']);
    expect(wrongVerdicts(sp, { foobar: false, Foobar: true, FOOBAR: true, barfoo: true })).toEqual([]);
  });

  it('COMPOUNDWORDMAX and COMPOUNDROOT', () => {
    const sp = mini('COMPOUNDFLAG X\nCOMPOUNDWORDMAX 2\nCOMPOUNDROOT R', ['foo/X', 'bar/X', 'baz/XR']);
    expect(wrongVerdicts(sp, { foobar: true, foobarfoo: false, foobaz: false, bazfoo: false })).toEqual([]);
  });

  it('memoises splits: long words of short parts stay fast, accepted or not', () => {
    const sp = mini('COMPOUNDFLAG X\nCOMPOUNDMIN 1', ['a/X', 'aa/X', 'aaa/X', 'b/X']);
    const t0 = performance.now();
    expect(sp.check('a'.repeat(90))).toBe(true);
    expect(sp.check(`${'a'.repeat(90)}c`)).toBe(false);
    expect(sp.check(`${'a'.repeat(45)}c${'a'.repeat(45)}`)).toBe(false);
    expect(sp.check(`${'ab'.repeat(45)}`)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('bounds COMPOUNDRULE recursion with a step budget', () => {
    const sp = mini('COMPOUNDMIN 1\nCOMPOUNDRULE 1\nCOMPOUNDRULE a*b', ['a/a', 'aa/a', 'aaa/a', 'b/b']);
    expect(sp.check('aaaab')).toBe(true);
    const t0 = performance.now();
    expect(sp.check(`${'a'.repeat(95)}c`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(sp.checker.compounder.lastExhausted).toBe(true);
  });
});
