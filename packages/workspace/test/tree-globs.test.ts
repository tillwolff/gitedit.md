import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFilter, resolveConfigText } from '../src/index';

/**
 * `include` and `exclude` of `.gitedit/config.yml` are matched by `@gitedit/platform`'s own matcher (review round 3:
 * R3-8, and P2 and P8 of the review of its fixes). They are somebody else's text in a repository somebody else wrote,
 * and picomatch froze on some of them: the workspace worker never delivered the page tree.
 *
 * picomatch is replaced here by a function that only notes what it was asked: a glob that reached it shows as a failed
 * test, and no test can hang in it.
 */

const { asked } = vi.hoisted(() => ({ asked: [] as string[] }));

vi.mock('picomatch', () => ({
  default: (globs: string | readonly string[]) => {
    asked.push(...[globs].flat());
    return () => false;
  },
}));

beforeEach(() => {
  asked.length = 0;
});

const yamlList = (globs: readonly string[]) => `[${globs.map((g) => JSON.stringify(g)).join(', ')}]`;
const configOf = (include: readonly string[], exclude: readonly string[]) =>
  resolveConfigText(`version: 1\ninclude: ${yamlList(include)}\nexclude: ${yamlList(exclude)}\n`);
/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('include and exclude globs of .gitedit/config.yml', () => {
  it('never reach picomatch, the defaults included', () => {
    const slow = ['*a*a*a*a*a*a*a*a*b', '+(a|aa)b', 'docs/x\\\\\\\\', `${'++?'.repeat(8)}x`, '[ab]+.md'];
    for (const config of [resolveConfigText(null), configOf(['**/*.md', ...slow], [...slow, 'drafts/**'])]) {
      const isTreeFile = createFileFilter(config);
      for (const path of ['docs/a.md', 'drafts/a.md', `${'+'.repeat(40)}.md`, `${'a'.repeat(250)}.md`, 'x/node_modules/y.md']) isTreeFile(path);
    }
    expect(asked).toEqual([]);
  });

  it('answer at once for a glob that ends in backslashes, which picomatch never finished compiling (P2)', () => {
    // `docs/x` and four backslashes: `createFileFilter` did not return, with no file needed.
    for (const glob of ['docs/x\\\\\\\\', '[\\\\\\\\', '*\\\\\\\\', 'a/\\\\\\\\\\\\', '{\\\\\\\\']) {
      const config = configOf(['**/*.md', glob], [glob]);
      expect([glob, config.diagnostics]).toEqual([glob, []]);
      expect(config.repo.exclude).toEqual([glob]);
      let isTreeFile: (path: string) => boolean = () => false;
      expect(time(() => (isTreeFile = createFileFilter(config)))).toBeLessThan(200);
      expect(isTreeFile('docs/a.md')).toBe(true);
    }
    // Two backslashes are one: the file whose name ends in two of them is the one that is meant.
    const isTreeFile = createFileFilter(configOf(['**'], ['docs/x\\\\\\\\']));
    expect(isTreeFile('docs/x\\\\')).toBe(false);
    expect(isTreeFile('docs/x\\')).toBe(true);
  });

  it('answer at once for ++?++?…x and a file named with plus signs, which took picomatch seconds to minutes (P2)', () => {
    const glob = `${'++?'.repeat(8)}x`;
    const config = configOf(['**/*.md'], [glob]);
    expect(config.diagnostics).toEqual([]);
    const isTreeFile = createFileFilter(config);
    const elapsed = time(() => {
      for (let n = 1; n <= 70; n++) expect(isTreeFile(`${'+'.repeat(n)}.md`)).toBe(true);
    });
    // Measured: under a millisecond. picomatch: 8 s for the name of 70 plus signs alone.
    expect(elapsed).toBeLessThan(500);
    expect(createFileFilter(configOf(['**'], [glob]))(`${'++a'.repeat(8)}x`)).toBe(false);
  });

  it('are read as patterns whatever their stars and alternatives, with nothing said about them (P8)', () => {
    // Each of these was "not used as a pattern" before: [glob, a file it excludes, a file it does not].
    const refused: readonly (readonly [string, string, string])[] = [
      ['v*.*.*/**', 'v1.2.3/a.md', 'v1.2/a.md'],
      ['docs/*-*-*.md', 'docs/a-b-c.md', 'docs/a-b.md'],
      ['**/*_*_*.md', 'docs/a_b_c.md', 'docs/a_b.md'],
      ['**/archive/**/old/**/*.md', 'x/archive/2020/old/a.md', 'x/archive/2020/a.md'],
      ['{docs,guides,api,reference,tutorials,examples}/{en,de,fr,es,it,ja}/**', 'api/ja/a.md', 'api/pt/a.md'],
      ['docs/Guide (old)/**', 'docs/Guide (old)/a.md', 'docs/Guide old/a.md'],
      ['**/* - Copy (*).md', 'docs/a - Copy (2).md', 'docs/a - Copy.md'],
      ['*a*a*a*a*a*a*a*a*b.md', 'xaxaxaxaxaxaxaxab.md', 'xaxaxaxaxaxaxab.md'],
      ['**/a/**/a/**/a/**/a/**/b.md', 'a/a/x/a/a/b.md', 'a/a/a/b.md'],
    ];
    for (const [glob, excluded, kept] of refused) {
      const config = configOf(['**/*.md'], [glob]);
      expect([glob, config.diagnostics]).toEqual([glob, []]);
      const isTreeFile = createFileFilter(config);
      expect([glob, isTreeFile(excluded), isTreeFile(kept)]).toEqual([glob, false, true]);
      // The same glob as the only thing to include.
      const only = createFileFilter(configOf([glob], []));
      expect([glob, only(excluded), only(kept)]).toEqual([glob, true, false]);
    }
  });

  it('say so where round brackets look like a group or a \\ stands before a letter, and match as they are written', () => {
    const config = configOf(['**/*.md', '+(a|aa)b'], ['docs/(en|de)/**', 'old (2019).md', 'docs\\drafts\\**', `${'a'.repeat(1024)}*`]);
    expect(config.diagnostics.map((d) => [d.pointer, d.severity, d.line])).toEqual([
      ['/include/1', 'warning', 2],
      ['/exclude/0', 'warning', 3],
      ['/exclude/2', 'warning', 3],
      ['/exclude/3', 'warning', 3],
    ]);
    expect(config.diagnostics.map((d) => d.message)).toEqual([
      'The round brackets are matched as they are written, not as a group: for alternatives write {a,b}, and \\( and \\) for brackets in a name.',
      'The round brackets are matched as they are written, not as a group: for alternatives write {a,b}, and \\( and \\) for brackets in a name.',
      'A \\ before a letter or a digit changes nothing: \\d is read as d. Folders are separated by /.',
      'Not used as a pattern, only as a path written exactly like this: it is longer than 1,024 characters.',
    ]);
    // The config still holds what the file says.
    expect(config.repo.exclude.slice(0, 3)).toEqual(['docs/(en|de)/**', 'old (2019).md', 'docs\\drafts\\**']);
    const isTreeFile = createFileFilter(config);
    expect(isTreeFile('docs/(en|de)/a.md')).toBe(false);
    expect(isTreeFile('docs/en/a.md')).toBe(true);
    expect(isTreeFile('old (2019).md')).toBe(false);
    expect(isTreeFile('old 2019.md')).toBe(true);
    expect(isTreeFile('docs/drafts/a.md')).toBe(true);
    expect(isTreeFile('+(a|aa)b')).toBe(true);
    expect(isTreeFile('aab')).toBe(false);
  });

  it('leave the defaults and ordinary patterns as they were', () => {
    const config = resolveConfigText('version: 1\nexclude: ["**/node_modules/**", "docs/_drafts/**", "*.{tmp,bak}.md"]\n');
    expect(config.diagnostics).toEqual([]);
    const isTreeFile = createFileFilter(config);
    expect(isTreeFile('docs/a.md')).toBe(true);
    expect(isTreeFile('docs/a.drawio.svg')).toBe(true);
    expect(isTreeFile('docs/_drafts/a.md')).toBe(false);
    expect(isTreeFile('x/node_modules/y/a.md')).toBe(false);
    expect(isTreeFile('a.tmp.md')).toBe(false);
    expect(isTreeFile('docs/.order')).toBe(false);
  });
});
