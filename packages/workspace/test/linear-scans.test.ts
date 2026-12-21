import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { safeFileStem } from '../src/assets/template';
import { repositoryDisplayName, type TreeSnapshot } from '../src/index';
import { stripHtmlTags } from '../src/tree/meta';
import { nodeIdForFolder } from '../src/tree/nav';

/**
 * Scans that replaced regular expressions CodeQL flagged (js/polynomial-redos, js/incomplete-multi-character-
 * sanitization): each gives what its expression gave for every input (the expressions are kept here as the measure)
 * and takes linear time on the runs that took the expressions the square of their length.
 */

const LONG = 128_000;
const RUNS = { numRuns: 4000 };
const text = (chars: readonly string[], maxLength = 14) => fc.array(fc.constantFrom(...chars), { maxLength }).map((cs) => cs.join(''));

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('stripHtmlTags', () => {
  /** The expression `stripHtmlTags` replaces, applied match by match. */
  const old = (s: string) => {
    let out = '';
    let at = 0;
    for (const m of s.matchAll(/<\/?[A-Za-z][^>]*>/g)) {
      out += s.slice(at, m.index);
      at = m.index + m[0].length;
    }
    return out + s.slice(at);
  };

  it('takes out what the expression took out, for every text (property)', () => {
    expect(stripHtmlTags('A <b>bold</b> <br/> <1> < a> </ b> x<y')).toBe('A bold  <1> < a> </ b> x<y');
    expect(stripHtmlTags('<scr<script>ipt>alert</script>')).toBe('ipt>alert');
    fc.assert(
      fc.property(text(['<', '/', '>', 'a', 'Z', '1', ' ', 'x']), (s) => {
        expect(stripHtmlTags(s)).toBe(old(s));
      }),
      RUNS,
    );
  });

  it('takes linear time on many unclosed tags', () => {
    expect(time(() => expect(stripHtmlTags('<a'.repeat(LONG))).toBe('<a'.repeat(LONG)))).toBeLessThan(1000);
  });
});

describe('nodeIdForFolder', () => {
  const tree = { docsRoot: 'docs', rootId: '/', nodes: new Map([['docs/a/', {}]]) } as unknown as TreeSnapshot;

  it('drops the slashes at the end of the folder path', () => {
    expect(['docs', 'docs///', 'docs/a', 'docs/a//', 'docs/b/', '/'].map((f) => nodeIdForFolder(tree, f))).toEqual([
      '/',
      '/',
      'docs/a/',
      'docs/a/',
      null,
      null,
    ]);
  });

  it('takes linear time on a path of many slashes', () => {
    expect(time(() => expect(nodeIdForFolder(tree, `docs${'/'.repeat(LONG)}a`)).toBeNull())).toBeLessThan(1000);
  });
});

describe('repositoryDisplayName', () => {
  it('names a folder by its last segment without the separators at its end (property)', () => {
    fc.assert(
      fc.property(
        text(['/', '\\', 'a', 'b']).filter((p) => p.length > 0),
        (p) => {
          const segs = p.replace(/[\\/]+$/, '').split(/[\\/]/);
          expect(repositoryDisplayName(null, p)).toBe(segs[segs.length - 1] || p);
        },
      ),
      RUNS,
    );
  });

  it('takes linear time on a path of many slashes', () => {
    expect(time(() => expect(repositoryDisplayName(null, `C:${'/'.repeat(LONG)}repo`)).toBe('repo'))).toBeLessThan(1000);
  });
});

describe('safeFileStem', () => {
  const old = (name: string): string => {
    let s = name.normalize('NFC').replace(/[<>:"/\\|?*]/g, '-');
    let out = '';
    for (const ch of s) out += ch.charCodeAt(0) < 0x20 ? '-' : ch;
    s = out.replace(/[. ]+$/, '').trim();
    const cps = Array.from(s);
    if (cps.length > 100)
      s = cps
        .slice(0, 100)
        .join('')
        .replace(/[. ]+$/, '')
        .trim();
    return s;
  };

  it('drops the dots and spaces at the end as the expression did (property)', () => {
    fc.assert(
      // No Windows device name can be made of these characters.
      fc.property(text(['.', ' ', '\t', 'a', '/', '\u00a0'], 120), (name) => {
        expect(safeFileStem(name)).toBe(old(name) || 'file');
      }),
      RUNS,
    );
    expect([safeFileStem('Notes. . '), safeFileStem(' . '), safeFileStem(`a${' .'.repeat(60)}b`)]).toEqual(['Notes', 'file', 'a']);
  });

  it('takes linear time on a name of many spaces', () => {
    expect(time(() => expect(safeFileStem(`a${' '.repeat(LONG)}b`)).toBe('a'))).toBeLessThan(1000);
  });
});
