import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createSpeller, decodeDictionary } from '../src/index';
import { parseAff, parseCompoundRule, trimBlanks } from '../src/aff';
import { ConvTable } from '../src/conv';
import { decodeFlags } from '../src/flags';
import { flagToString, mini, wrongVerdicts } from './helpers';

/** FR-CHECK-12 / D-33: `.aff` and `.dic` parsing, flag types, aliases and charsets (hand-written mini fixtures). */

describe('.aff / .dic parser robustness', () => {
  it('handles a BOM, comments, CRLF, tabs, morphology after the condition and blank lines', () => {
    const aff = '﻿# a comment\r\nSET UTF-8\r\n\r\nSFX S Y 1\r\nSFX\tS\t0\ts\t.\tis:plural  # trailing\r\nPFX U Y 1\r\nPFX U 0 un .\r\n';
    const sp = createSpeller({ aff, dic: '3\r\ncat/S po:noun\r\ndog/S\tst:dog\r\nhappy/U\r\n' }, { lang: 'en' });
    expect(wrongVerdicts(sp, { cat: true, cats: true, dogs: true, unhappy: true, happy: true, 'po:noun': false, noun: false })).toEqual([]);
  });

  it('reads escaped slashes, a leading slash as a word character, and skips tab-indented .dic lines', () => {
    const sp = mini('SET UTF-8', ['and\\/or', '/etc', '\tLicense: some text here', 'x\\/y/', 'plain']);
    expect(wrongVerdicts(sp, { 'and/or': true, '/etc': true, License: false, 'some text here': false, 'x/y': true, plain: true })).toEqual([]);
  });

  it('treats the count line only as a hint (too small, too large, with a comment, or missing)', () => {
    const many = createSpeller({ aff: '', dic: '1\nalpha\nbeta\ngamma\n' }, { lang: 'en' });
    expect(['alpha', 'beta', 'gamma'].every((w) => many.check(w))).toBe(true);
    const fewer = createSpeller({ aff: '', dic: '99 # produced by a tool\nalpha\n' }, { lang: 'en' });
    expect(fewer.check('alpha')).toBe(true);
    const none = createSpeller({ aff: '', dic: 'alpha\nbeta\n' }, { lang: 'en' });
    expect(none.check('alpha') && none.check('beta')).toBe(true);
  });

  it('keeps homonyms as separate entries with their own flags', () => {
    const sp = mini(
      `NEEDAFFIX X
       SFX S Y 1
       SFX S 0 s .
       SFX E Y 1
       SFX E 0 en .`,
      ['haus/XE', 'haus/S'],
    );
    // merged flags would put NEEDAFFIX on the plain homonym and reject "haus"
    expect(wrongVerdicts(sp, { haus: true, hauss: true, hausen: true })).toEqual([]);
  });

  it('is lenient with malformed lines and reports them', () => {
    const aff = parseAff('SFX A Y 2\nSFX A 0\nSFX A 0 s .\nPFX\nREP 1\nREP onlyone\nSFX B Y 3\nSFX B 0 x .\n');
    expect(aff.suffixes.map((s) => s.append)).toEqual(['s', 'x']);
    expect(aff.warnings.length).toBeGreaterThanOrEqual(3);
    expect(aff.warnings.join('\n')).toContain('missing');
  });

  it('skips comment and blank lines inside counted tables and blocks', () => {
    const aff = parseAff('REP 2\nREP a b\n# comment\n\nREP c d\nSFX A Y 2\n# inside\nSFX A 0 s .\nSFX A 0 es .\n');
    expect(aff.rep.map((r) => r.pattern)).toEqual(['a', 'c']);
    expect(aff.suffixes.map((s) => s.append)).toEqual(['s', 'es']);
  });

  it('parses REP anchors and underscores, MAP groups, KEY default, BREAK default and BREAK 0', () => {
    const aff = parseAff('REP 3\nREP ^alot$ a_lot\nREP f ph\nREP ^ab ba\nMAP 2\nMAP aáâ\nMAP (ss)ß\n');
    expect(aff.rep).toEqual([
      { pattern: 'alot', out: ['', '', '', 'a lot'] },
      { pattern: 'f', out: ['ph', '', '', ''] },
      { pattern: 'ab', out: ['', 'ba', '', ''] },
    ]);
    expect(aff.map).toEqual([
      ['a', 'á', 'â'],
      ['ss', 'ß'],
    ]);
    expect(aff.key).toBe('qwertyuiop|asdfghjkl|zxcvbnm');
    expect(aff.breakPatterns).toEqual(['-', '^-', '-$']);
    expect(parseAff('BREAK 0\n').breakPatterns).toEqual([]);
    expect(parseAff('BREAK 2\nBREAK -\nBREAK .\n').breakPatterns).toEqual(['-', '.']);
  });

  it('parses the compound and suggestion directives', () => {
    const aff = parseAff(
      [
        'COMPOUNDMIN 0',
        'COMPOUNDWORDMAX 4',
        'CHECKCOMPOUNDPATTERN 2',
        'CHECKCOMPOUNDPATTERN oo/A b/B # comment',
        'CHECKCOMPOUNDPATTERN 0/C z repl',
        'MAXNGRAMSUGS 3',
        'NOSPLITSUGS',
        'TRY abc',
        'WORDCHARS -.',
        'PSEUDOROOT h',
      ].join('\n'),
    );
    expect(aff.compoundMin).toBe(1);
    expect(aff.compoundWordMax).toBe(4);
    expect(aff.compoundPatterns).toEqual([
      { pattern: 'oo', cond: 'A'.codePointAt(0), pattern2: 'b', cond2: 'B'.codePointAt(0), replacement: undefined },
      { pattern: '0', cond: 'C'.codePointAt(0), pattern2: 'z', cond2: undefined, replacement: 'repl' },
    ]);
    expect(aff.maxNgramSugs).toBe(3);
    expect(aff.noSplitSugs).toBe(true);
    expect(aff.tryChars).toBe('abc');
    expect(aff.wordChars).toBe('-.');
    expect(aff.flags.needAffix).toBe('h'.codePointAt(0));
    expect(parseAff('').compoundMin).toBe(3);
  });
});

describe('flags (char, long, num, UTF-8, aliases)', () => {
  it('decodes flags as code points, pairs or numbers', () => {
    expect(decodeFlags('aB', 'char')).toEqual([97, 66]);
    expect(decodeFlags('Üé', 'char')).toEqual([0xdc, 0xe9]);
    expect(decodeFlags('😀x', 'utf8')).toEqual([0x1f600, 0x78]);
    expect(decodeFlags('AaBbC', 'long').map((f) => flagToString(f, 'long'))).toEqual(['Aa', 'Bb']);
    expect(decodeFlags('101,7, 9,x', 'num')).toEqual([101, 7, 9]);
  });

  it('char flags are case-sensitive', () => {
    const sp = mini('SFX c Y 1\nSFX c 0 s .\nSFX C Y 1\nSFX C 0 ed .', ['walk/c']);
    expect(wrongVerdicts(sp, { walks: true, walked: false })).toEqual([]);
  });

  it('FLAG long', () => {
    const sp = mini('FLAG long\nSFX Aa Y 1\nSFX Aa 0 s .\nSFX Ab Y 1\nSFX Ab 0 ed .', ['walk/AaAb', 'talk/Aa']);
    expect(wrongVerdicts(sp, { walks: true, walked: true, talks: true, talked: false })).toEqual([]);
  });

  it('FLAG num', () => {
    const sp = mini('FLAG num\nSFX 101 Y 1\nSFX 101 0 s .\nSFX 7 Y 1\nSFX 7 0 ed .', ['walk/101,7', 'talk/101']);
    expect(wrongVerdicts(sp, { walks: true, walked: true, talks: true, talked: false })).toEqual([]);
  });

  it('FLAG UTF-8 and non-ASCII single-character flags', () => {
    for (const header of ['FLAG UTF-8\n', '']) {
      const sp = mini(`${header}SFX é Y 1\nSFX é 0 s .\nSFX Ü Y 1\nSFX Ü 0 ed .`, ['walk/éÜ', 'talk/é']);
      expect(wrongVerdicts(sp, { walks: true, walked: true, talks: true, talked: false })).toEqual([]);
    }
  });

  it('AF aliases in the .dic and in continuation classes', () => {
    const sp = mini(
      `FLAG long
       AF 3
       AF AaAb # 1
       AF Aa # 2
       AF Bb # 3
       SFX Aa Y 1
       SFX Aa 0 er/3 .
       SFX Ab Y 1
       SFX Ab 0 ed .
       SFX Bb Y 1
       SFX Bb 0 s .`,
      ['walk/1', 'talk/2'],
    );
    expect(wrongVerdicts(sp, { walker: true, walked: true, walkers: true, talker: true, talkers: true, talked: false })).toEqual([]);
  });

  it('a flag can be an affix class and a special marker at the same time', () => {
    // like igerman98, where `f` is CIRCUMFIX and also the name of SFX f (ph -> f)
    const sp = mini('CIRCUMFIX f\nSFX f Y 1\nSFX f ph f ph', ['graph/f']);
    expect(sp.aff.flags.circumfix).toBe('f'.codePointAt(0));
    expect(wrongVerdicts(sp, { graph: true, graf: true, grapf: false })).toEqual([]);
  });

  it('parses COMPOUNDRULE with quantifiers and parenthesised flags', () => {
    const show = (src: string, mode: 'char' | 'long' | 'num') => parseCompoundRule(src, mode).map((i) => `${flagToString(i.flag, mode)}${i.q}`);
    expect(show('n*1t', 'char')).toEqual(['n*', '1', 't']);
    expect(show('a?b*c', 'char')).toEqual(['a?', 'b*', 'c']);
    expect(show('(N1)(n2)*', 'long')).toEqual(['N1', 'n2*']);
    expect(show('(101)*(7)', 'num')).toEqual(['101*', '7']);
  });
});

describe('ICONV / OCONV tables', () => {
  it('replaces the longest match, honours start/end anchors and underscores', () => {
    const t = new ConvTable();
    t.add('a', 'b');
    t.add('ab', 'X');
    t.add('_q', 'S');
    t.add('z_', 'E');
    t.add('o_o', '0');
    expect(t.convert('cab')).toBe('cX');
    expect(t.convert('aa')).toBe('bb');
    expect(t.convert('qq')).toBe('Sq');
    expect(t.convert('zz')).toBe('zE');
    expect(t.convert('o o')).toBe('0');
    expect(t.convert('none')).toBe('none');
  });
});

describe('decodeDictionary (SET charsets)', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const bytes = (...b: number[]) => new Uint8Array(b);
  const cat = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };

  it('UTF-8, with and without BOM', () => {
    const d = decodeDictionary(enc('﻿SET UTF-8\n'), enc('﻿1\ncafé\n'));
    expect(d.aff).toBe('SET UTF-8\n');
    expect(d.dic).toBe('1\ncafé\n');
    expect(createSpeller(d, { lang: 'fr' }).check('café')).toBe(true);
  });

  it('ISO8859-1 (also without SET), ISO8859-2, ISO8859-15, KOI8-R, microsoft-cp1251', () => {
    expect(decodeDictionary(enc('SET ISO8859-1\n'), cat(enc('1\ncaf'), bytes(0xe9, 0x85))).dic).toBe('1\ncafé\u0085');
    expect(decodeDictionary(enc('# no SET\n'), cat(enc('1\n'), bytes(0xe9))).dic).toBe('1\né');
    expect(decodeDictionary(enc('SET ISO8859-2\n'), bytes(0xb1)).dic).toBe('ą');
    expect(decodeDictionary(enc('SET ISO-8859-15\n'), bytes(0xa4)).dic).toBe('€');
    expect(decodeDictionary(enc('SET KOI8-R\n'), bytes(0xc1)).dic).toBe('а');
    expect(decodeDictionary(enc('SET microsoft-cp1251\n'), bytes(0xe0)).dic).toBe('а');
  });

  it('throws ENCODING_UNSUPPORTED for other sets', () => {
    expect(() => decodeDictionary(enc('SET ISCII-DEVANAGARI\n'), enc('1\n'))).toThrowError(expect.objectContaining({ code: 'ENCODING_UNSUPPORTED' }));
    expect(() => decodeDictionary(enc('SET EBCDIC\n'), enc('1\n'))).toThrowError(expect.objectContaining({ code: 'ENCODING_UNSUPPORTED' }));
  });
});

// The parser trimmed every line with `/^[ \t]+|[ \t]+$/g`, which walks from every blank of a run inside the line to
// the end of the run (CodeQL js/polynomial-redos). `trimBlanks` trims in one pass and gives what it gave.
describe('trimBlanks', () => {
  it('takes the spaces and tabs at both ends as the expression did (property)', () => {
    expect([trimBlanks(' \tSFX A Y 1 \t'), trimBlanks('\u00a0x\u00a0'), trimBlanks(' \t '), trimBlanks('a')]).toEqual(['SFX A Y 1', '\u00a0x\u00a0', '', 'a']);
    fc.assert(
      fc.property(fc.array(fc.constantFrom(' ', '\t', 'a', '\u00a0', '\u3000'), { maxLength: 14 }), (cs) => {
        const line = cs.join('');
        expect(trimBlanks(line)).toBe(line.replace(/^[ \t]+|[ \t]+$/g, ''));
      }),
      { numRuns: 4000 },
    );
  });

  it('takes linear time on a line of many tabs', () => {
    const started = performance.now();
    const aff = parseAff(`TRY a${'\t'.repeat(64_000)}b\nREP 1\nREP a b\n`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(aff.rep).toHaveLength(1);
  });
});
