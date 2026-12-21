// Linear scans that replace regexes CodeQL flagged as js/polynomial-redos (#196): each must give the same result as
// the regex it replaces (checked against that regex on small inputs) and finish quickly on the inputs that made the
// regex backtrack.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { atxHeadingText, headingIndex, unlink } from '../src/internal/source';
import { parseWordDiff } from '../src/index';

const OLD_ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const oldAtx = (line: string) => {
  const m = OLD_ATX.exec(line);
  return m ? (m[2] ?? '') : null;
};
const oldUnlink = (raw: string) => raw.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
const oldWordDiff = (markup: string) => {
  const out: { op: '' | 'add' | 'del'; text: string }[] = [];
  const re = /\[-(.*?)-\]|\{\+(.*?)\+\}/g;
  let last = 0;
  for (let m = re.exec(markup); m; m = re.exec(markup)) {
    if (m.index > last) out.push({ op: '', text: markup.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ op: 'del', text: m[1] });
    else out.push({ op: 'add', text: m[2] ?? '' });
    last = m.index + m[0].length;
  }
  if (last < markup.length) out.push({ op: '', text: markup.slice(last) });
  return out;
};

/** Each case gives the same result with the scan as with the old regex. */
const sameAs = <T>(cases: string[], scan: (s: string) => T, regex: (s: string) => T) =>
  expect(cases.map((c) => [c, scan(c)])).toEqual(cases.map((c) => [c, regex(c)]));
const text = (...units: string[]) => fc.string({ unit: fc.constantFrom(...units), maxLength: 24 });
const elapsed = (f: () => unknown) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

describe('ATX heading scan (#196)', () => {
  it('matches the ATX regex', () => {
    sameAs(
      ['# Title', '  ## Title ##', '### a # b ###  ', '#', '#\t', '####### no', '#no', '    # code', '# ###', '# a#', '# a\r', '# \u2028x'],
      atxHeadingText,
      oldAtx,
    );
    fc.assert(
      fc.property(text(' ', '\t', '#', 'a', '\n', '\r', '\u2028'), (line) => {
        expect(atxHeadingText(line)).toBe(oldAtx(line));
      }),
      { numRuns: 3000 },
    );
  });

  it('stays linear on long runs of blanks', () => {
    const line = `#${' \t'.repeat(50_000)}x${'\t'.repeat(50_000)}#\u2028`;
    expect(elapsed(() => headingIndex([line, line, `# ${'\t'.repeat(100_000)}`]))).toBeLessThan(1000);
  });
});

describe('link label scan (#196)', () => {
  it('matches the link regex', () => {
    sameAs(['See [docs](a.md) and ![logo](x.png)!', '[a]b](c)', '[a](b(c)d)', '![[x]](y)', '!![a](b)', '[a]('], unlink, oldUnlink);
    fc.assert(
      fc.property(text('[', ']', '(', ')', '!', 'a', '\n'), (raw) => {
        expect(unlink(raw)).toBe(oldUnlink(raw));
      }),
      { numRuns: 3000 },
    );
  });

  it('stays linear on many unclosed brackets', () => {
    expect(elapsed(() => unlink('[\\'.repeat(100_000)))).toBeLessThan(1000);
    expect(elapsed(() => unlink('[]('.repeat(100_000)))).toBeLessThan(1000);
  });
});

describe('word-diff markup scan (#196)', () => {
  it('matches the word-diff regex', () => {
    sameAs(['the [-queue-]{+event bus+}.', '[-]', '[--]', '{++}', '[-a\nb-]{+c+}', '{+[-x-]+}', '[-a{+b-]+}'], parseWordDiff, oldWordDiff);
    fc.assert(
      fc.property(text('[', ']', '{', '}', '-', '+', 'a', '\n', '\u2029'), (markup) => {
        expect(parseWordDiff(markup)).toEqual(oldWordDiff(markup));
      }),
      { numRuns: 3000 },
    );
  });

  it('stays linear on many unclosed runs', () => {
    expect(elapsed(() => parseWordDiff('[-a'.repeat(100_000)))).toBeLessThan(1000);
    expect(elapsed(() => parseWordDiff('{{+a'.repeat(100_000)))).toBeLessThan(1000);
    expect(elapsed(() => parseWordDiff(`${'[-{+'.repeat(50_000)}\n-]+}`))).toBeLessThan(1000);
  });
});
