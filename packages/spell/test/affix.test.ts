import { describe, expect, it } from 'vitest';
import { parseCondition, testPrefixCondition, testSuffixCondition } from '../src/condition';
import { mini, wrongVerdicts } from './helpers';

/** FR-CHECK-12 / D-33: affixes at lookup time (hand-written mini fixtures, one per feature). */

describe('conditions', () => {
  it('match by code point at the start (prefixes) or the end (suffixes)', () => {
    const c = parseCondition('[^aeiou]y');
    expect(testSuffixCondition(c, 'cry')).toBe(true);
    expect(testSuffixCondition(c, 'play')).toBe(false);
    expect(testSuffixCondition(c, 'y')).toBe(false); // shorter than the condition
    expect(testPrefixCondition(parseCondition('[hH]a'), 'Haus')).toBe(true);
    expect(testPrefixCondition(parseCondition('[hH]a'), 'aus')).toBe(false);
    expect(testSuffixCondition(parseCondition('ß'), 'Fuß')).toBe(true);
    expect(testSuffixCondition(parseCondition('[.]'), 'a.')).toBe(true); // dots in groups are literal
    expect(testSuffixCondition(parseCondition('[.]'), 'ab')).toBe(false);
    expect(testSuffixCondition(parseCondition('.b'), 'b')).toBe(false);
    expect(testSuffixCondition(parseCondition('😀'), 'x😀')).toBe(true); // astral characters are one position
    expect(testSuffixCondition(parseCondition('.😀'), '😀')).toBe(false);
    expect(parseCondition('.')).toBeNull();
  });
});

describe('affixes', () => {
  it('strip, append and conditions', () => {
    const sp = mini(
      `SFX D Y 4
       SFX D 0 d e
       SFX D y ied [^aeiou]y
       SFX D 0 ed [^ey]
       SFX D 0 ed [aeiou]y
       SFX L Y 1
       SFX L 0 ly abc
       SFX M Y 1
       SFX M 0 s .b`,
      ['bake/D', 'cry/D', 'play/D', 'walk/D', 'bc/L', 'xabc/L', 'b/M', 'ab/M'],
    );
    expect(
      wrongVerdicts(sp, {
        baked: true,
        bakeed: false,
        cried: true,
        cryed: false,
        played: true,
        plaied: false,
        walked: true,
        bcly: false, // stem shorter than the condition
        xabcly: true,
        bs: false,
        abs: true,
      }),
    ).toEqual([]);
  });

  it('prefix + suffix cross products (Y / N)', () => {
    const sp = mini(
      `PFX R Y 1
       PFX R 0 re .
       PFX Q N 1
       PFX Q 0 pre .
       SFX D Y 1
       SFX D 0 ed .
       SFX N N 1
       SFX N 0 ing .`,
      ['work/RDN', 'test/QD'],
    );
    expect(
      wrongVerdicts(sp, { rework: true, worked: true, reworked: true, working: true, reworking: false, pretest: true, tested: true, pretested: false }),
    ).toEqual([]);
  });

  it('prefixes that strip characters (igerman98 PFX m) and zero affixes', () => {
    const sp = mini(
      `BREAK 0
       PFX m Y 2
       PFX m A -a A
       PFX m a -A/O a
       ONLYINCOMPOUND O
       SFX Z Y 1
       SFX Z 0 0 .`,
      ['Arbeit/m', 'arbeit/m', 'zero/Z'],
    );
    expect(wrongVerdicts(sp, { '-arbeit': true, Arbeit: true, '-Arbeit': false, zero: true })).toEqual([]);
  });

  it('FULLSTRIP allows an empty stem before the strip characters are put back', () => {
    const dic = ['abc/X', 'zabc/X'];
    const rule = 'SFX X Y 1\nSFX X abc x .';
    expect(wrongVerdicts(mini(rule, dic), { zx: true, x: false })).toEqual([]);
    expect(wrongVerdicts(mini(`FULLSTRIP\n${rule}`, dic), { zx: true, x: true })).toEqual([]);
  });

  it('suffixes on suffixes (continuation classes, twofold suffixes)', () => {
    const sp = mini('SFX A Y 1\nSFX A 0 er/B .\nSFX B Y 1\nSFX B 0 s .', ['walk/A']);
    expect(wrongVerdicts(sp, { walker: true, walkers: true, walks: false, walkerss: false })).toEqual([]);
  });

  it('suffixes that enable prefixes, and prefixes that enable suffixes', () => {
    // French-style elision: the zero suffix carries the prefix flag
    const fr = mini("PFX P Y 1\nPFX P 0 l' .\nSFX S Y 1\nSFX S 0 0/P .", ['homme/S']);
    expect(wrongVerdicts(fr, { homme: true, "l'homme": true, lhomme: false })).toEqual([]);
    // a conditional suffix enabled by the prefix's continuation class
    const en = mini('PFX P Y 1\nPFX P 0 un/S .\nSFX S Y 1\nSFX S 0 able .', ['do/P']);
    expect(wrongVerdicts(en, { undo: true, undoable: true, doable: false })).toEqual([]);
  });

  it('NEEDAFFIX on roots and on affixes', () => {
    const sp = mini(
      `NEEDAFFIX X
       PFX R Y 1
       PFX R 0 re .
       SFX S Y 1
       SFX S 0 s .
       SFX A Y 1
       SFX A 0 er/XB .
       SFX B Y 1
       SFX B 0 s .`,
      ['stem/XS', 'walk/AR'],
    );
    expect(
      wrongVerdicts(sp, {
        stem: false, // pseudo-root
        stems: true,
        walker: false, // the suffix needs another affix
        rewalker: true,
        walkers: true,
        walk: true,
      }),
    ).toEqual([]);
  });

  it('CIRCUMFIX: prefix and suffix both carry the flag, or neither', () => {
    const sp = mini(
      `CIRCUMFIX X
       PFX A Y 1
       PFX A 0 ge/X .
       SFX T Y 2
       SFX T 0 t/AX .
       SFX T 0 en .`,
      ['mach/T'],
    );
    expect(wrongVerdicts(sp, { gemacht: true, macht: false, machen: true, gemachen: false, gemach: false })).toEqual([]);
  });

  it('ONLYINCOMPOUND affixes are not allowed in plain words', () => {
    const sp = mini('ONLYINCOMPOUND O\nSFX S Y 2\nSFX S 0 s/O .\nSFX S 0 e .', ['walk/S']);
    expect(wrongVerdicts(sp, { walks: false, walke: true })).toEqual([]);
  });

  it('affixed forms keep the root case rules', () => {
    const sp = mini('SFX S Y 1\nSFX S 0 s .', ['Paris/S', 'hello/S']);
    expect(wrongVerdicts(sp, { Pariss: true, PARISS: true, pariss: false, Hellos: true, HELLOS: true, hellos: true })).toEqual([]);
  });
});
