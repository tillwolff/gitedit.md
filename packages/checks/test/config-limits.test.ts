import { describe, expect, it, vi } from 'vitest';
import {
  MAX_AVOID_LENGTH,
  MAX_AVOID_SPELLINGS,
  MAX_CHECKS_FILE_BYTES,
  MAX_CONFIG_DIAGNOSTICS,
  MAX_IGNORE_ENTRIES,
  MAX_OVERRIDE_FILES,
  MAX_OVERRIDES,
  MAX_TERMINOLOGY_ENTRIES,
  checkPage,
  effectiveSeverity,
  isIgnoredPage,
  parseChecksConfig,
  type CheckContext,
  type ChecksConfig,
} from '../src/index';

/** How many lists of globs were compiled: the matcher itself is the real one. */
const compiled = vi.hoisted(() => ({ lists: 0 }));
vi.mock('@gitedit/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@gitedit/platform')>();
  const compileGlobs: typeof actual.compileGlobs = (globs, budget) => {
    compiled.lists++;
    return actual.compileGlobs(globs, budget);
  };
  return { ...actual, compileGlobs };
});

/**
 * A `.gitedit/checks.json` under the megabyte with very many entries (P3 of the review of the round 3 fixes; the
 * files and sizes are the review's). Its matchers were compiled again for every page and every spelling to avoid was
 * a regular expression of its own: the review measured 3.7 s for a page of three lines, and 43 s in one piece for the
 * first page.
 *
 * Now a config's globs are compiled once, the lists have limits that Settings → Checks names, and the spellings are
 * found in one walk over the text. The time limits here are far above what was measured (in the comments) and far
 * below what the old code took, which still ended: these tests fail without the fix, they do not hang.
 */

const page = 'docs/guides/getting-started/installing-on-windows.md';
const small = '# Installing\n\nSome text about the instalation with a [link](other.md) and more words to check.\n';
const para = 'The quick brown fox jumps over the lazy dog and keeps running through the documentation of the product.\n\n';

const contextOf = (config: ChecksConfig): CheckContext =>
  ({
    config,
    files: [page],
    isPage: () => true,
    headings: () => undefined,
    spelling: null,
    projectWords: new Map(),
    ignored: () => false,
  }) as unknown as CheckContext;

/** As many `make(i)` joined by commas as fit into a file of a megabyte. */
function fill(make: (i: number) => string, around: number): string[] {
  const items: string[] = [];
  let size = around;
  for (let i = 0; ; i++) {
    const item = make(i);
    if (size + item.length + 1 > MAX_CHECKS_FILE_BYTES) return items;
    items.push(item);
    size += item.length + 1;
  }
}

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('a checks.json of a megabyte with very many entries (P3)', () => {
  it.each([
    ['a glob', (i: number) => `{"files":"d${i.toString(36)}/*.md","rules":{"spelling":"off"}}`, 'd5/a.md'],
    ['a plain path', (i: number) => `{"files":"d${i.toString(36)}.md","rules":{"spelling":"off"}}`, 'd5.md'],
  ])('uses the first 1,000 of 20,000 overrides with %s each, says so, and checks a page in milliseconds', (_name, make, matching) => {
    const items = fill(make, 40);
    expect(items.length).toBeGreaterThan(20_000);
    const { config, diagnostics } = parseChecksConfig(`{"version":1,"overrides":[${items.join(',')}]}`);
    expect(config.overrides).toHaveLength(MAX_OVERRIDES);
    expect(diagnostics).toEqual([
      {
        severity: 'warning',
        code: 'CONFIG_INVALID',
        pointer: '/overrides/1000',
        message: 'Only the first 1,000 overrides are used; this one and those after it are left out.',
        line: 1,
      },
    ]);
    expect(effectiveSeverity(config, 'spelling/misspelled', matching)).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', page)).toBe('warning');
    // Measured: 2 to 8 ms for the hundred questions, 4 to 27 ms for the page. The review: 0.4 s for one question, 3.7 s for the page.
    expect(
      time(() => {
        for (let i = 0; i < 100; i++) effectiveSeverity(config, 'spelling/misspelled', `docs/page-${i}.md`);
      }),
    ).toBeLessThan(1000);
    expect(time(() => checkPage({ path: page, text: small }, contextOf(config)))).toBeLessThan(1000);
  });

  it('compiles the globs of a config once, whatever their number: thirty thousand overrides that no limit cut', () => {
    // A config that was not read from a file, so that the limit of 1,000 does not help: what counts is that the
    // matchers are made once. Before, 30,000 of them for every question: 0.4 s each in the review, and still 60 ms
    // each with the matcher of our own behind the old cache of 256 lists.
    const overrides = Array.from({ length: 30_000 }, (_, i) => ({ files: [`d${i.toString(36)}/*.md`], rules: { spelling: 'off' as const } }));
    const config = { ...parseChecksConfig('{}').config, overrides };
    // Measured: 40 ms for the first question (it compiles), 150 ms for the hundred after it.
    expect(time(() => effectiveSeverity(config, 'spelling/misspelled', page))).toBeLessThan(3000);
    expect(
      time(() => {
        for (let i = 0; i < 100; i++) effectiveSeverity(config, 'spelling/misspelled', `docs/page-${i}.md`);
      }),
    ).toBeLessThan(2000);
    expect(effectiveSeverity(config, 'spelling/misspelled', 'd5/a.md')).toBe('off');
    // The patterns of all lists together have a limit; the lists over it only stand for their own text.
    expect(effectiveSeverity(config, 'spelling/misspelled', `d${(29_999).toString(36)}/a.md`)).toBe('warning');
    expect(effectiveSeverity(config, 'spelling/misspelled', `d${(29_999).toString(36)}/*.md`)).toBe('off');
  });

  it('compiles each list of a config once, however many pages are asked about', () => {
    // 300 overrides: more than the 256 lists the cache held that was thrown away when it was full.
    const overrides = Array.from({ length: 300 }, (_, i) => ({ files: [`d${i}/**`, `e${i}/*.md`], rules: { spelling: 'off' } }));
    const before = compiled.lists;
    const { config } = parseChecksConfig(JSON.stringify({ version: 1, ignore: ['old/**'], overrides }));
    for (let i = 0; i < 500; i++) {
      const path = `docs/part-${i % 7}/page-${i}.md`;
      expect([isIgnoredPage(config, path), effectiveSeverity(config, 'spelling/misspelled', path)]).toEqual([false, 'warning']);
    }
    expect(effectiveSeverity(config, 'spelling/misspelled', 'd299/a/b.md')).toBe('off');
    expect(isIgnoredPage(config, 'old/a.md')).toBe(true);
    // The list of "ignore" and one for each override.
    expect(compiled.lists - before).toBe(301);
  });

  it('uses the first 10,000 of 80,000 ignore entries and the first 16,384 characters of patterns, and says both', () => {
    const items = fill((i) => `"d${i.toString(36)}/*.md"`, 30);
    expect(items.length).toBeGreaterThan(80_000);
    const { config, diagnostics } = parseChecksConfig(`{"version":1,"ignore":[${items.join(',')}]}`);
    expect(config.ignore).toHaveLength(MAX_IGNORE_ENTRIES);
    expect(diagnostics.map((d) => [d.pointer, d.severity, d.message])).toEqual([
      ['/ignore/10000', 'warning', 'Only the first 10,000 entries of this list are used; this one and those after it are left out.'],
      [
        '/ignore/1968',
        'warning',
        'The patterns of this file are longer than 16,384 characters together: this one and the patterns after it are used only as paths written exactly like them.',
      ],
    ]);
    expect(isIgnoredPage(config, 'd5/a.md')).toBe(true);
    expect(isIgnoredPage(config, `d${(1967).toString(36)}/a.md`)).toBe(true);
    expect(isIgnoredPage(config, `d${(1968).toString(36)}/a.md`)).toBe(false);
    expect(isIgnoredPage(config, `d${(1968).toString(36)}/*.md`)).toBe(true);
    // Measured: 3 ms for the hundred questions, 4 ms for the page. The review: 1.3 s for the first question, 0.9 s for the page.
    expect(
      time(() => {
        for (let i = 0; i < 100; i++) isIgnoredPage(config, `docs/page-${i}.md`);
      }),
    ).toBeLessThan(1000);
    expect(time(() => checkPage({ path: page, text: small }, contextOf(config)))).toBeLessThan(1000);
  });

  it('holds ten thousand plain paths in "ignore" without counting them as patterns', () => {
    const paths = Array.from({ length: 10_000 }, (_, i) => `docs/part-${i}/notes \\(${i}\\).md`);
    const { config, diagnostics } = parseChecksConfig(JSON.stringify({ version: 1, ignore: [...paths, '**/drafts/**'] }));
    expect(diagnostics.map((d) => d.pointer)).toEqual(['/ignore/10000']);
    expect(isIgnoredPage(config, 'docs/part-9999/notes (9999).md')).toBe(true);
    expect(isIgnoredPage(config, 'docs/part-9999/notes (1).md')).toBe(false);
    // The pattern after the ten thousandth entry is left out.
    expect(isIgnoredPage(config, 'docs/drafts/a.md')).toBe(false);
    const { config: under, diagnostics: none } = parseChecksConfig(JSON.stringify({ version: 1, ignore: [...paths.slice(1), '**/drafts/**'] }));
    expect(none).toEqual([]);
    expect(isIgnoredPage(under, 'docs/drafts/a.md')).toBe(true);
  });

  it('counts the patterns of "ignore" and of every override together, in the order of the file', () => {
    const long = (i: number) => `${`part-${i}-`.padEnd(1023, 'x')}*`;
    const settings = {
      version: 1,
      ignore: Array.from({ length: 10 }, (_, i) => long(i)),
      overrides: [
        { files: Array.from({ length: 5 }, (_, i) => long(10 + i)), rules: { spelling: 'off' } },
        { files: ['docs/exact.md', long(15), long(16), '*.txt'], rules: { spelling: 'off' } },
        { files: ['*.png', 'docs/other.md'], rules: { spelling: 'off' } },
      ],
    };
    const { config, diagnostics } = parseChecksConfig(JSON.stringify(settings, null, 2));
    // Sixteen patterns of 1,024 characters fit; the seventeenth is the third entry of the second override.
    expect(diagnostics.map((d) => [d.pointer, d.message.startsWith('The patterns of this file are longer than 16,384 characters together:'), d.line])).toEqual([
      ['/overrides/1/files/2', true, 32],
    ]);
    const name = (i: number) => `${`part-${i}-`.padEnd(1023, 'x')}.md`;
    expect(isIgnoredPage(config, name(9))).toBe(true);
    expect(effectiveSeverity(config, 'spelling/misspelled', name(15))).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', name(16))).toBe('warning');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'a.txt')).toBe('warning');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'a.png')).toBe('warning');
    // Entries without a wildcard are not patterns: they go on working.
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/exact.md')).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/other.md')).toBe('off');
  });

  it('counts an entry by its place in the list, whether it is used or not', () => {
    // A megabyte of entries that are no texts was half a million diagnostics.
    const { config, diagnostics } = parseChecksConfig(
      `{"version":1,"ignore":[${'0,'.repeat(MAX_IGNORE_ENTRIES)}"drafts/**"],"overrides":[${'0,'.repeat(MAX_OVERRIDES)}{"files":"docs/**","rules":{"spelling":"off"}}],"terminology":[${'0,'.repeat(MAX_TERMINOLOGY_ENTRIES)}{"use":"u","avoid":"a"}]}`,
    );
    expect([config.ignore, config.overrides, config.terminology]).toEqual([[], [], []]);
    // One thing to say for each entry up to the limit of its list and one for the cut: 13,003. The first hundred are
    // said, and one line more for the rest.
    const all = MAX_IGNORE_ENTRIES + MAX_OVERRIDES + MAX_TERMINOLOGY_ENTRIES + 3;
    expect(diagnostics).toHaveLength(MAX_CONFIG_DIAGNOSTICS + 1);
    expect(diagnostics.at(-1)).toEqual({
      severity: 'warning',
      code: 'CONFIG_INVALID',
      pointer: '',
      message: `${(all - MAX_CONFIG_DIAGNOSTICS).toLocaleString('en-US')} more problems of this file are not listed.`,
    });
    // With few enough problems each cut list has its line.
    const cut = parseChecksConfig(
      `{"version":1,"ignore":[${'"a",'.repeat(MAX_IGNORE_ENTRIES)}"drafts/**"],"overrides":[${'{"files":"docs/**","rules":{}},'.repeat(MAX_OVERRIDES)}{"files":"x/**","rules":{}}],"terminology":[${'{"use":"u","avoid":"a"},'.repeat(MAX_TERMINOLOGY_ENTRIES)}{"use":"u","avoid":"a"}]}`,
    );
    expect(cut.diagnostics.map((d) => d.pointer)).toEqual(['/ignore/10000', '/overrides/1000', '/terminology/2000']);
    expect(cut.diagnostics.every((d) => d.message.startsWith('Only the first'))).toBe(true);
  });

  // Each thing said about the file goes from the checks worker to the window and into Settings → Checks: a megabyte of
  // unknown keys was 150,000 notes, a megabyte of wrong entries as many warnings.
  it('says at most a hundred problems and a hundred notes about one file, and how many more there are', () => {
    const keys = Array.from({ length: 150_000 }, (_, i) => `"k${i}":1`).join(',');
    const text = `{"version":1,${keys},"language":7,"rules":{${Array.from({ length: 120 }, (_, i) => `"no-such-rule-${i}":"off"`).join(',')}}}`;
    expect(text.length).toBeLessThan(MAX_CHECKS_FILE_BYTES * 2);
    const started = performance.now();
    const { diagnostics } = parseChecksConfig(text);
    expect(performance.now() - started).toBeLessThan(5000);
    const notes = diagnostics.filter((d) => d.severity === 'info');
    const problems = diagnostics.filter((d) => d.severity !== 'info');
    expect(notes).toHaveLength(MAX_CONFIG_DIAGNOSTICS + 1);
    expect(notes.at(-1)!.message).toMatch(/^[\d,]+ more notes of this file are not listed\.$/);
    expect(problems.length).toBeLessThanOrEqual(MAX_CONFIG_DIAGNOSTICS + 1);
    expect(diagnostics.length).toBeLessThanOrEqual(2 * MAX_CONFIG_DIAGNOSTICS + 2);
    // One more than the limit says "1 more problem … is".
    const one = parseChecksConfig(`{"version":1,"ignore":[${'0,'.repeat(MAX_CONFIG_DIAGNOSTICS + 1)}"a"]}`);
    expect(one.diagnostics.at(-1)!.message).toBe('1 more problem of this file is not listed.');
    expect(one.diagnostics).toHaveLength(MAX_CONFIG_DIAGNOSTICS + 1);
    expect(parseChecksConfig(`{"version":1,"ignore":[${'0,'.repeat(MAX_CONFIG_DIAGNOSTICS)}"a"]}`).diagnostics).toHaveLength(MAX_CONFIG_DIAGNOSTICS);
  });

  it('uses the first 100 "files" of an override and says so', () => {
    const files = Array.from({ length: 101 }, (_, i) => `d${i}/**`);
    const { config, diagnostics } = parseChecksConfig(JSON.stringify({ version: 1, overrides: [{ files, rules: { spelling: 'off' } }] }));
    expect(config.overrides[0]!.files).toHaveLength(MAX_OVERRIDE_FILES);
    expect(diagnostics.map((d) => [d.pointer, d.message])).toEqual([
      ['/overrides/0/files/100', 'Only the first 100 entries of this list are used; this one and those after it are left out.'],
    ]);
    expect(effectiveSeverity(config, 'spelling/misspelled', 'd99/a.md')).toBe('off');
    expect(effectiveSeverity(config, 'spelling/misspelled', 'd100/a.md')).toBe('warning');
  });

  it('remembers the answers for one page only, and gives the right ones for the next', () => {
    const { config } = parseChecksConfig(
      JSON.stringify({
        version: 1,
        ignore: ['old/**'],
        overrides: [
          { files: ['docs/**'], rules: { spelling: 'off', 'link/broken-internal': 'info' } },
          { files: ['docs/api/**'], rules: { spelling: 'error' } },
        ],
      }),
    );
    for (let round = 0; round < 2; round++) {
      expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/a.md')).toBe('off');
      expect(effectiveSeverity(config, 'link/broken-internal', 'docs/a.md')).toBe('info');
      expect(effectiveSeverity(config, 'spelling/misspelled', 'docs/api/a.md')).toBe('error');
      expect(effectiveSeverity(config, 'link/broken-internal', 'docs/api/a.md')).toBe('info');
      expect(isIgnoredPage(config, 'old/a.md')).toBe(true);
      expect(effectiveSeverity(config, 'spelling/misspelled', 'old/a.md')).toBe('off');
      expect(isIgnoredPage(config, 'docs/a.md')).toBe(false);
      expect(effectiveSeverity(config, 'spelling/misspelled', 'src/a.md')).toBe('warning');
    }
  });
});

describe('very many spellings to avoid (P3)', () => {
  const pageOf = (kb: number) => `# Title\n\n${para.repeat(Math.ceil((kb * 1024) / para.length))}`;

  it('uses the first 2,000 of 30,000 terminology entries, says so, and checks pages of 1, 10 and 50 KB at once', () => {
    const items = fill((i) => `{"use":"u","avoid":["a${i.toString(36)}"]}`, 40);
    expect(items.length).toBeGreaterThan(30_000);
    const { config, diagnostics } = parseChecksConfig(`{"version":1,"terminology":[${items.join(',')}]}`);
    expect(config.terminology).toHaveLength(MAX_TERMINOLOGY_ENTRIES);
    expect(diagnostics.map((d) => [d.pointer, d.severity, d.message])).toEqual([
      ['/terminology/2000', 'warning', 'Only the first 2,000 terms are used; this one and those after it are left out.'],
    ]);
    const context = contextOf(config);
    // Measured: 10, 34 and 68 ms, the first page included. The review: 43 s for the first page, then 0.4 to 15 s a page.
    for (const kb of [1, 10, 50]) expect([kb, time(() => checkPage({ path: page, text: pageOf(kb) }, context)) < 3000]).toEqual([kb, true]);
    // The entries are a0, a1 and so on in base 36: a5 is the sixth, a1jk the first one over the limit.
    const found = checkPage({ path: page, text: 'The a5 here, the a1jj next to it, the a1jk there.\n' }, context).filter((p) => p.rule === 'terms/glossary');
    expect(found.map((p) => p.data?.word)).toEqual(['a5', 'a1jj']);
  });

  it('finds the spellings of three thousand entries that no limit cut without a regular expression for each', () => {
    // A config that was not read from a file. Before: 8 s for this page, most of it to compile the six thousand
    // expressions, again whenever the file changed, and each ran over every page.
    const terminology = Array.from({ length: 3000 }, (_, i) => ({ use: 'u', avoid: [`a${i.toString(36)}`, `b${i.toString(36)} c`] }));
    const context = contextOf({ ...parseChecksConfig('{}').config, terminology });
    // Measured: 17 ms.
    expect(time(() => checkPage({ path: page, text: pageOf(10) }, context))).toBeLessThan(1000);
    const found = checkPage({ path: page, text: 'The a5 here, the  B5\tC there.\n' }, context).filter((p) => p.rule === 'terms/glossary');
    expect(found.map((p) => p.data?.word)).toEqual(['a5', 'B5\tC']);
  });

  it('uses the first 100 spellings of a term and those of up to 100 characters, and says so', () => {
    const avoid = [...Array.from({ length: 98 }, (_, i) => `old${i}`), 'x'.repeat(MAX_AVOID_LENGTH + 1), 'y'.repeat(MAX_AVOID_LENGTH), 'late'];
    const { config, diagnostics } = parseChecksConfig(
      JSON.stringify({
        version: 1,
        terminology: [
          { use: 'new', avoid },
          { use: 'short', avoid: 'z'.repeat(101) },
        ],
      }),
    );
    expect(diagnostics.map((d) => [d.pointer, d.message])).toEqual([
      ['/terminology/0/avoid/100', 'Only the first 100 entries of this list are used; this one and those after it are left out.'],
      ['/terminology/0/avoid/98', 'A spelling to avoid has at most 100 characters; this one is left out.'],
      ['/terminology/1/avoid', 'A spelling to avoid has at most 100 characters; this one is left out.'],
      ['/terminology/1/avoid', 'A term needs "avoid" (spellings to replace); it is ignored.'],
    ]);
    expect(config.terminology).toHaveLength(1);
    expect(config.terminology[0]!.avoid).toHaveLength(MAX_AVOID_SPELLINGS - 1);
    expect(config.terminology[0]!.avoid.at(-1)).toBe('y'.repeat(100));
  });
});
