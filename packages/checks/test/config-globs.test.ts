import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectiveSeverity, isIgnoredPage, parseChecksConfig } from '../src/index';

/**
 * The globs of `.gitedit/checks.json` (`ignore`, `overrides[].files`) are matched by `@gitedit/platform`'s own matcher
 * (review round 3: R3-8, and P2 and P8 of the review of its fixes). They are somebody else's text in a repository
 * somebody else wrote, and picomatch froze on some of them: the checks worker never answered again.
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

const config = (settings: object) => parseChecksConfig(JSON.stringify({ version: 1, ...settings }));
const filesOff = (files: readonly string[]) => ({ overrides: [{ files, rules: { spelling: 'off' } }] });
/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('globs of .gitedit/checks.json', () => {
  it('never reach picomatch', () => {
    const globs = ['docs/old/**', '*a*a*a*a*a*a*a*a*b', '+(a|aa)b', 'docs/x\\\\\\\\', `${'++?'.repeat(8)}x`, '{a,aa}+b', '**/*.md'];
    const parsed = config({ ignore: globs, ...filesOff(globs) });
    for (const page of ['docs/a.md', 'docs/old/a.md', `${'+'.repeat(40)}.md`, 'a'.repeat(250)]) {
      isIgnoredPage(parsed.config, page);
      effectiveSeverity(parsed.config, 'spelling/misspelled', page);
    }
    expect(asked).toEqual([]);
  });

  it('answer at once for a glob that ends in backslashes, which picomatch never finished compiling (P2)', () => {
    // `docs/x` and four backslashes: `createFileFilter` and `isIgnoredPage` did not return.
    for (const glob of ['docs/x\\\\\\\\', '[\\\\\\\\', '*\\\\\\\\', 'a/\\\\\\\\\\\\', '{\\\\\\\\']) {
      const parsed = config({ ignore: [glob], ...filesOff([glob]) });
      expect([glob, parsed.diagnostics]).toEqual([glob, []]);
      expect(time(() => isIgnoredPage(parsed.config, 'docs/a.md'))).toBeLessThan(200);
      expect(isIgnoredPage(parsed.config, 'docs/a.md')).toBe(false);
      expect(effectiveSeverity(parsed.config, 'spelling/misspelled', 'docs/a.md')).toBe('warning');
    }
    // Two backslashes are one: the page whose name ends in two of them is the one that is meant.
    const parsed = config({ ignore: ['docs/x\\\\\\\\'] });
    expect(isIgnoredPage(parsed.config, 'docs/x\\\\')).toBe(true);
    expect(isIgnoredPage(parsed.config, 'docs/x\\')).toBe(false);
  });

  it('answer at once for ++?++?…x and a file named with plus signs, which took picomatch seconds to minutes (P2)', () => {
    const glob = `${'++?'.repeat(8)}x`;
    const parsed = config({ ignore: [glob], ...filesOff([glob]) });
    expect(parsed.diagnostics).toEqual([]);
    const elapsed = time(() => {
      for (let n = 1; n <= 70; n++) {
        isIgnoredPage(parsed.config, `${'+'.repeat(n)}.md`);
        effectiveSeverity(parsed.config, 'spelling/misspelled', `${'+'.repeat(n)}.md`);
      }
    });
    // Measured: under a millisecond. picomatch: 8 s for the name of 70 plus signs alone.
    expect(elapsed).toBeLessThan(500);
    // A plus sign is a plus sign.
    expect(isIgnoredPage(parsed.config, `${'++a'.repeat(8)}x`)).toBe(true);
    expect(isIgnoredPage(parsed.config, `${'+a'.repeat(8)}x`)).toBe(false);
  });

  it('are read as patterns whatever their stars and alternatives, with nothing said about them (P8)', () => {
    const endings =
      'png,jpg,jpeg,gif,svg,webp,avif,bmp,ico,tif,tiff,pdf,zip,gz,tar,mp4,mov,webm,mp3,wav,ogg,woff,woff2,ttf,otf,eot,psd,ai,sketch,fig,xd,drawio';
    // Each of these was "not used as a pattern" before: [glob, a page it ignores, a page it does not].
    const refused: readonly (readonly [string, string, string])[] = [
      ['v*.*.*/**', 'v1.2.3/a.md', 'v1.2/a.md'],
      ['2024-*-*-*.md', '2024-05-01-news.md', '2024-05-news.md'],
      ['docs/*-*-*.md', 'docs/a-b-c.md', 'docs/a-b.md'],
      ['**/release-notes-*.*.*.md', 'docs/release-notes-1.2.3.md', 'docs/release-notes-1.2.md'],
      ['**/*_*_*.md', 'docs/a_b_c.md', 'docs/a_b.md'],
      ['**/archive/**/old/**/*.md', 'x/archive/2020/old/a.md', 'x/archive/2020/a.md'],
      [`**/*.{${endings}}`, 'img/a.drawio', 'img/a.md'],
      ['{docs,guides,api,reference,tutorials,examples}/{en,de,fr,es,it,ja}/**', 'api/ja/a.md', 'api/pt/a.md'],
      ['docs/Guide (old)/**', 'docs/Guide (old)/a.md', 'docs/Guide old/a.md'],
      ['**/* - Copy (*).md', 'docs/a - Copy (2).md', 'docs/a - Copy.md'],
      ['*a*a*a*a*a*a*a*a*b', 'xaxaxaxaxaxaxaxab', 'xaxaxaxaxaxaxab'],
      ['**/a/**/a/**/a/**/a/**/b', 'a/a/x/a/a/b', 'a/a/a/b'],
      ['{a,aa}+b', 'aa+b', 'aaab'],
    ];
    for (const [glob, ignored, checked] of refused) {
      const parsed = config({ ignore: [glob], ...filesOff([glob]) });
      expect([glob, parsed.diagnostics]).toEqual([glob, []]);
      expect([glob, isIgnoredPage(parsed.config, ignored), isIgnoredPage(parsed.config, checked)]).toEqual([glob, true, false]);
      const only = config(filesOff([glob])).config;
      expect([glob, effectiveSeverity(only, 'spelling/misspelled', ignored), effectiveSeverity(only, 'spelling/misspelled', checked)]).toEqual([
        glob,
        'off',
        'warning',
      ]);
    }
  });

  it('say so where round brackets look like a group, and match as they are written', () => {
    const parsed = config({ ignore: ['docs/(en|de)/**', '+(a|aa)b', 'docs/notes (1).md', 'docs/notes \\(2\\).md'], ...filesOff(['docs/@(api|sdk)/*.md']) });
    expect(parsed.diagnostics.map((d) => [d.pointer, d.severity, d.code, d.line])).toEqual([
      ['/ignore/0', 'warning', 'CONFIG_INVALID', 1],
      ['/ignore/1', 'warning', 'CONFIG_INVALID', 1],
      ['/overrides/0/files/0', 'warning', 'CONFIG_INVALID', 1],
    ]);
    expect(parsed.diagnostics[0]!.message).toBe(
      'The round brackets are matched as they are written, not as a group: for alternatives write {a,b}, and \\( and \\) for brackets in a name.',
    );
    // The config still holds what the file says.
    expect(parsed.config.ignore).toEqual(['docs/(en|de)/**', '+(a|aa)b', 'docs/notes (1).md', 'docs/notes \\(2\\).md']);
    expect(isIgnoredPage(parsed.config, 'docs/(en|de)/a.md')).toBe(true);
    expect(isIgnoredPage(parsed.config, 'docs/en/a.md')).toBe(false);
    expect(isIgnoredPage(parsed.config, '+(a|aa)b')).toBe(true);
    expect(isIgnoredPage(parsed.config, 'aab')).toBe(false);
    // A page with brackets in its name is ignored, written with or without backslashes, and nothing else is.
    expect(isIgnoredPage(parsed.config, 'docs/notes (1).md')).toBe(true);
    expect(isIgnoredPage(parsed.config, 'docs/notes (2).md')).toBe(true);
    expect(isIgnoredPage(parsed.config, 'docs/notes 1.md')).toBe(false);
    expect(effectiveSeverity(parsed.config, 'spelling/misspelled', 'docs/@(api|sdk)/a.md')).toBe('off');
    expect(effectiveSeverity(parsed.config, 'spelling/misspelled', 'docs/api/a.md')).toBe('warning');
  });

  it('say so for a single pattern in "files", for a \\ before a letter and for a glob that is too long', () => {
    const long = `${'a'.repeat(1024)}*`;
    const parsed = config({ ignore: ['docs\\drafts\\**', long], overrides: [{ files: '(a|b).md', rules: { spelling: 'off' } }] });
    expect(parsed.diagnostics.map((d) => [d.pointer, d.message])).toEqual([
      ['/ignore/0', 'A \\ before a letter or a digit changes nothing: \\d is read as d. Folders are separated by /.'],
      ['/ignore/1', 'Not used as a pattern, only as a path written exactly like this: it is longer than 1,024 characters.'],
      [
        '/overrides/0/files',
        'The round brackets are matched as they are written, not as a group: for alternatives write {a,b}, and \\( and \\) for brackets in a name.',
      ],
    ]);
    expect(isIgnoredPage(parsed.config, long)).toBe(true);
    expect(isIgnoredPage(parsed.config, `${'a'.repeat(1024)}b`)).toBe(false);
    // `\d` is a `d` and `\*` a star as it is written: not the folder that was meant, which is why it is said.
    expect(isIgnoredPage(parsed.config, 'docsdrafts*x')).toBe(true);
    expect(isIgnoredPage(parsed.config, 'docs/drafts/x')).toBe(false);
  });
});
