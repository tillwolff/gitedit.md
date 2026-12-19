import { describe, expect, it } from 'vitest';
import { GitEditError, type FileSystem, type RelPath } from '@gitedit/platform';
import {
  DEFAULT_REPO_CONFIG,
  MAX_CONFIG_FILE_BYTES,
  MAX_CONFIG_LIST_ENTRIES,
  MAX_CONFIG_NOTES,
  MAX_CONFIG_QUOTED,
  MAX_CONFIG_SAID,
  MAX_CONFIG_YAML_ERRORS,
  REPO_CONFIG_PATH,
  buildTree,
  createFileFilter,
  createMemoryFileSystem,
  loadResolvedConfig,
  mergeWithDefaults,
  readConfigText,
  resolveConfigText,
  setConfigScalarInText,
  setSpacesInConfigText,
  type ResolvedConfig,
  type TreeInputFile,
} from '../src/index';

/**
 * What `.gitedit/config.yml` can cost (P4 of the review of the round 3 fixes; the files and sizes are the review's
 * where it had some). The file is the repository's own and is read without being asked: by the workspace worker for
 * the page tree, and its lists by the checks worker. It had no limit on its size or on its lists, and the way it was
 * read as YAML took the square of the number of keys.
 *
 * The time limits here are far above what was measured (in the comments) and far below what the old code took, which
 * still ended: these tests fail without the fix, they do not hang.
 */

/** The size limit, written out: the sizes of the files made here do not depend on the code under test. */
const MEGABYTE = 1024 * 1024;

const TOO_LARGE = { severity: 'error', pointer: '', message: 'The config file is larger than 1 MB, so it is not used; the defaults are used.' };
const LIST_TOO_LONG = 'Only the first 1,000 entries of this list are used; this one and those after it are left out.';
const OVER_BUDGET =
  'The patterns of this file are longer than 16,384 characters together: this one and the patterns after it are used only as paths written exactly like them.';

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

/** `make(i)` on a line each, as many as fit into `bytes` with `head` before them. */
function fill(head: string, make: (i: number) => string, bytes: number): { text: string; count: number } {
  const lines: string[] = [];
  let size = head.length;
  for (let i = 0; ; i++) {
    const line = make(i);
    if (size + line.length + 1 > bytes) return { text: `${head}${lines.join('\n')}\n`, count: lines.length };
    lines.push(line);
    size += line.length + 1;
  }
}

const what = (config: ResolvedConfig) => config.diagnostics.map((d) => [d.pointer, d.severity, d.message, d.line]);

describe('a .gitedit/config.yml of more than a megabyte (P4)', () => {
  it("is not parsed: the defaults and one diagnostic, for the review's file of 8 MB", () => {
    // `exclude` globs up to 8 MB: 3.2 s to read as YAML, then the worker ran out of memory.
    const { text, count } = fill('version: 1\nspaces:\n  - docs\nexclude:\n', (i) => `  - "d${i}/*.md"`, 8 * MEGABYTE);
    expect(count).toBeGreaterThan(400_000);
    let config = resolveConfigText(null);
    // Measured: under 1 ms.
    expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(500);
    expect(config.diagnostics).toEqual([TOO_LARGE]);
    expect(config.repo).toEqual(DEFAULT_REPO_CONFIG);
    expect([config.fileExists, config.space.root, config.docsRootSource]).toEqual([true, '', 'default']);
    // The user's own docs root still applies.
    expect(resolveConfigText(text, { docsRoot: 'handbook' as RelPath }).space.root).toBe('handbook');
  });

  it('is used up to exactly a megabyte, counted in bytes of UTF-8', () => {
    expect([MAX_CONFIG_FILE_BYTES, MAX_CONFIG_LIST_ENTRIES]).toEqual([MEGABYTE, 1000]);
    const head = 'version: 1\nspaces:\n  - docs\n# ';
    const exactly = `${head}${'x'.repeat(MEGABYTE - head.length - 1)}\n`;
    expect(new TextEncoder().encode(exactly)).toHaveLength(MEGABYTE);
    expect([resolveConfigText(exactly).space.root, resolveConfigText(exactly).diagnostics]).toEqual(['docs', []]);
    expect(resolveConfigText(`${exactly}\n`).diagnostics).toEqual([TOO_LARGE]);
    // Fewer characters than the limit, more bytes.
    const wide = `${head}${'é'.repeat(MEGABYTE / 2)}\n`;
    expect(wide.length).toBeLessThan(MEGABYTE);
    expect(resolveConfigText(wide).diagnostics).toEqual([TOO_LARGE]);
    expect(resolveConfigText(`${head}${'é'.repeat(MEGABYTE / 2 - head.length)}\n`).diagnostics).toEqual([]);
  });

  /** A file system that notes how the config was read. */
  function noting(fs: FileSystem): { fs: FileSystem; reads: (string | number)[] } {
    const reads: (string | number)[] = [];
    return {
      reads,
      fs: {
        ...fs,
        readFile: (p, o) => {
          reads.push('readFile');
          return fs.readFile(p, o);
        },
        readMany: (ps, o) => {
          reads.push(o?.maxBytes ?? 'readMany without a limit');
          return fs.readMany(ps, o);
        },
      },
    };
  }

  it('is read up to the limit and one byte, never whole', async () => {
    const head = 'version: 1\nspaces:\n  - docs\n';
    const large = noting(createMemoryFileSystem({ [REPO_CONFIG_PATH]: `${head}${'# comment\n'.repeat(800_000)}` }));
    const config = await loadResolvedConfig(large.fs, { docsRoot: 'handbook' as RelPath });
    expect(large.reads).toEqual([MEGABYTE + 1]);
    expect(config.diagnostics).toEqual([TOO_LARGE]);
    expect([config.fileExists, config.space.root, config.repo]).toEqual([true, 'handbook', DEFAULT_REPO_CONFIG]);

    const exactly = noting(createMemoryFileSystem({ [REPO_CONFIG_PATH]: `${head}${'#'.repeat(MEGABYTE - head.length)}` }));
    expect([(await loadResolvedConfig(exactly.fs)).space.root, exactly.reads]).toEqual(['docs', [MEGABYTE + 1]]);
    const over = noting(createMemoryFileSystem({ [REPO_CONFIG_PATH]: `${head}${'#'.repeat(MEGABYTE - head.length + 1)}` }));
    expect((await loadResolvedConfig(over.fs)).diagnostics).toEqual([TOO_LARGE]);
  });

  it('tells a missing file from one that could not be read with one more read', async () => {
    const none = noting(createMemoryFileSystem());
    expect((await loadResolvedConfig(none.fs)).fileExists).toBe(false);
    expect(none.reads).toEqual([MEGABYTE + 1, 'readFile']);
    expect(await readConfigText(none.fs)).toBeNull();
    // A file the batch read leaves out (as the hosts do for a file they cannot read): the read's own error is thrown.
    const locked: FileSystem = {
      ...createMemoryFileSystem(),
      readFile: () => Promise.reject(new GitEditError('PERMISSION_DENIED', 'No access to .gitedit/config.yml.')),
    };
    await expect(loadResolvedConfig(locked)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    // A file that is no text is an invalid config, not a missing one.
    const binary = createMemoryFileSystem({ [REPO_CONFIG_PATH]: new Uint8Array([0xff, 0xfe, 0x00, 0xd8, 0x00]) });
    expect([(await loadResolvedConfig(binary)).fileExists, (await loadResolvedConfig(binary)).diagnostics.map((d) => d.severity)]).toEqual([true, ['error']]);
  });

  it('is not changed by Setup or by the switch of the page order: nothing is overwritten', async () => {
    const large = `version: 1\n${'# comment\n'.repeat(110_000)}`;
    const refused = {
      code: 'CONFIG_INVALID',
      message: '.gitedit/config.yml is larger than 1 MB, so it is not used; make it smaller before changing this setting.',
    };
    await expect(readConfigText(createMemoryFileSystem({ [REPO_CONFIG_PATH]: large }))).rejects.toMatchObject(refused);
    expect(() => setSpacesInConfigText(large, [{ name: 'Docs', root: 'docs' as RelPath }])).toThrow(expect.objectContaining(refused));
    expect(() => setConfigScalarInText(large, ['pages', 'order'], 'orderFile')).toThrow(expect.objectContaining(refused));
  });
});

describe('the lists of .gitedit/config.yml (P4)', () => {
  it("uses the first 1,000 globs of the review's `exclude` of a megabyte, says so, and filters files at once", () => {
    // 41 ms for every file of the repository with picomatch: 3.5 minutes of the workspace worker for 5,000 files.
    const { text, count } = fill('version: 1\nexclude:\n', (i) => `  - "d${i}/*.md"`, MEGABYTE);
    expect(count).toBeGreaterThan(50_000);
    let config = resolveConfigText(null);
    // Measured: 0.3 s, nearly all of it the YAML parser.
    expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(5000);
    expect(config.repo.exclude).toHaveLength(1000);
    expect(what(config)).toEqual([['/exclude/1000', 'warning', LIST_TOO_LONG, 1003]]);
    let isTreeFile = createFileFilter(resolveConfigText(null));
    // Measured: 2 ms to make the filter, 60 ms for the 5,000 files.
    expect(time(() => (isTreeFile = createFileFilter(config)))).toBeLessThan(500);
    expect(
      time(() => {
        for (let i = 0; i < 5000; i++) isTreeFile(`docs/guides/part-${i}/page-${i}.md` as RelPath);
      }),
    ).toBeLessThan(1000);
    expect(['d5/a.md', 'd999/a.md', 'd1000/a.md', 'docs/a.md'].map((p) => isTreeFile(p as RelPath))).toEqual([false, false, true, true]);
  });

  it('has the limit for every list of the file', () => {
    const names = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => `  - ${make(i)}`).join('\n');
    const text = [
      'version: 1',
      'spaces:',
      names(1001, (i) => `{ name: s${i}, root: docs/s${i} }`),
      'include:',
      names(1002, (i) => `"docs/s${i}/*.md"`),
      'pages:',
      `  folderPageFiles: [${Array.from({ length: 1001 }, (_, i) => `n${i}.md`).join(', ')}]`,
      'git:',
      '  protectedBranches:',
      names(1001, (i) => `release/${i}`).replace(/^/gm, '  '),
      '',
    ].join('\n');
    const config = resolveConfigText(text);
    expect(what(config)).toEqual([
      ['/spaces/1000', 'warning', LIST_TOO_LONG, 1003],
      ['/include/1000', 'warning', LIST_TOO_LONG, 2005],
      ['/pages/folderPageFiles/1000', 'warning', LIST_TOO_LONG, 2008],
      ['/git/protectedBranches/1000', 'warning', LIST_TOO_LONG, 3011],
    ]);
    expect([config.repo.spaces, config.repo.include, config.repo.pages.folderPageFiles, config.repo.git.protectedBranches].map((l) => l.length)).toEqual([
      1000, 1000, 1000, 1000,
    ]);
    expect([config.repo.spaces.at(-1), config.repo.include.at(-1), config.repo.pages.folderPageFiles.at(-1), config.repo.git.protectedBranches.at(-1)]).toEqual(
      [{ name: 's999', root: 'docs/s999' }, 'docs/s999/*.md', 'n999.md', 'release/999'],
    );
    // A thousand entries are no problem.
    expect(resolveConfigText(`version: 1\nexclude:\n${names(1000, (i) => `"d${i}/**"`)}\n`).diagnostics).toEqual([]);
  });

  it('counts an entry by its place in the list, whether it is used or not', () => {
    // A megabyte of entries that are no texts was half a million diagnostics.
    const config = resolveConfigText(`version: 1\nexclude: [${'0, '.repeat(1000)}"drafts/**"]\nspaces: [${'0, '.repeat(1000)}docs]\n`);
    expect([config.repo.exclude, config.space.root]).toEqual([[], '']);
    expect(config.diagnostics).toHaveLength(2003);
    expect(what(config).filter((d) => d[2] === LIST_TOO_LONG || d[0] === '/spaces')).toEqual([
      ['/exclude/1000', 'warning', LIST_TOO_LONG, 2],
      ['/spaces/1000', 'warning', LIST_TOO_LONG, 3],
      ['/spaces', 'warning', 'No valid space is defined; using the repository root.', 3],
    ]);
  });

  it('counts the patterns of `include` and `exclude` together, in that order, and says where they are over the limit', () => {
    const long = (i: number) => `${`part-${i}-`.padEnd(1023, 'x')}*`;
    const named = (i: number) => `${`part-${i}-`.padEnd(1023, 'x')}.md` as RelPath;
    const list = (entries: readonly (string | number)[]) => entries.map((e) => `  - ${JSON.stringify(e)}`).join('\n');
    // `exclude` stands first in the file, and is counted second. Ten patterns of 1,024 characters and `**/*.md` in
    // `include` leave room for five more: the sixth pattern of `exclude` is its eighth entry.
    const exclude = [5, 'docs/exact.md', long(10), long(11), long(12), long(13), long(14), long(15), 'drafts/**', 'docs/other.md'];
    const include = [...Array.from({ length: 10 }, (_, i) => long(i)), '**/*.md'];
    const config = resolveConfigText(`version: 1\nexclude:\n${list(exclude)}\ninclude:\n${list(include)}\n`);
    expect(what(config)).toEqual([
      ['/exclude/0', 'warning', 'Expected a text entry; it is ignored.', 3],
      ['/exclude/7', 'warning', OVER_BUDGET, 10],
    ]);
    const isTreeFile = createFileFilter(config);
    expect(isTreeFile(named(9))).toBe(true);
    expect(isTreeFile('docs/a.md' as RelPath)).toBe(true);
    // The fifth pattern of `exclude` is one; the sixth and `drafts/**` after it only stand for their own text.
    expect(isTreeFile(named(14))).toBe(false);
    expect(isTreeFile(named(15))).toBe(true);
    expect(isTreeFile('drafts/a.md' as RelPath)).toBe(true);
    // Entries without a wildcard are not patterns: they go on working.
    expect(isTreeFile('docs/exact.md' as RelPath)).toBe(false);
    expect(isTreeFile('docs/other.md' as RelPath)).toBe(false);
  });
});

describe('.gitedit/config.yml read as YAML in time that grows with the file (P4)', () => {
  const keys = (n: number) => Array.from({ length: n }, (_, i) => `k${i}: 0`).join('\n');

  it('says an unknown key with its line, for 8,000 of them', () => {
    // Before: 0.5 s for the parser's check that no key is written twice (every key against all before it) and 4 s to
    // find the line of each diagnostic (every key again for each); 7 minutes for 80,000 keys under the megabyte.
    const text = `version: 1\n${keys(8000)}\nspaces:\n  - docs\n`;
    let config = resolveConfigText(null);
    // Measured: 0.1 s.
    expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(1500);
    expect(config.space.root).toBe('docs');
    // The first hundred of them, each with its line, and how many more there are (R3-16).
    expect(config.diagnostics).toHaveLength(MAX_CONFIG_NOTES + 1);
    expect([what(config)[0], what(config)[99], what(config)[100]]).toEqual([
      ['/k0', 'info', 'Unknown key (kept).', 2],
      ['/k99', 'info', 'Unknown key (kept).', 101],
      ['', 'info', '7,900 more notes of this file are not listed.', undefined],
    ]);
    // The keys themselves are all kept.
    expect(Object.keys(config.repo)).toContain('k7999');
  });

  it('says a value that is not used with the line of its key, in mappings and lists', () => {
    const text = [
      'version: 1',
      'pages:',
      '  # a comment',
      '  order: sideways',
      '  folderPageFiles:',
      '    - README.md',
      '    - 5',
      'assets: { warnSizeKB: -1 }',
      '',
    ];
    expect(what(resolveConfigText(text.join('\n')))).toEqual([
      ['/pages/order', 'warning', 'Expected one of "alphabetical", "frontmatter", "orderFile"; using the default.', 4],
      ['/pages/folderPageFiles/1', 'warning', 'Expected a text entry; it is ignored.', 7],
      ['/assets/warnSizeKB', 'warning', 'Expected a whole number of 0 or more; using the default.', 8],
    ]);
  });

  it('still refuses a key that is written twice in one mapping, with its line', () => {
    const twice = (line: number) => ['', 'error', 'YAML error: Map keys must be unique. The defaults are used.', line];
    expect(what(resolveConfigText('version: 1\nspaces:\n  - docs\nversion: 1\n'))).toEqual([twice(4)]);
    expect(resolveConfigText('version: 1\nspaces:\n  - docs\nversion: 1\n').space.root).toBe('');
    expect(what(resolveConfigText('version: 1\npages:\n  order: orderFile\n  treeLabel: title\n  order: alphabetical\n'))).toEqual([twice(5)]);
    expect(what(resolveConfigText('version: 1\ngit: { branchPrefix: a/, pullStrategy: merge, branchPrefix: b/ }\n'))).toEqual([twice(2)]);
    expect(what(resolveConfigText('spaces:\n  - { name: a, root: docs, name: b }\nassets:\n  fileName: a\n  fileName: b\nspaces: []\n'))).toEqual([
      twice(2),
      twice(5),
      twice(6),
    ]);
    // The same key in two mappings, and a number next to the text of the same digits, are not written twice.
    expect(what(resolveConfigText('version: 1\npages:\n  order: orderFile\nassets:\n  order: 1\n1: a\n"1": b\n')).map((d) => [d[0], d[1]])).toEqual([
      ['/1', 'info'],
      ['/assets/order', 'info'],
    ]);
  });

  it('reads a hundred aliases and refuses more, at once', () => {
    const pairs = (n: number) => Array.from({ length: n }, (_, i) => `  - &a${i} 0\n  - *a${i}`).join('\n');
    // The docs root is an alias too: one and 99, then one and 100.
    const text = (aliases: number) => `version: 1\nname: &name docs\nspaces:\n  - *name\nother:\n${pairs(aliases - 1)}\n`;
    const refused = [['', 'error', 'YAML error: The file has more than 100 aliases (*name). The defaults are used.', 4]];
    expect([resolveConfigText(text(100)).space.root, what(resolveConfigText(text(100))).map((d) => d[1])]).toEqual(['docs', ['info', 'info']]);
    expect([resolveConfigText(text(101)).space.root, what(resolveConfigText(text(101)))]).toEqual(['', refused]);
    // Before: every anchor of the file was looked at for every alias, 3.8 s for these 12,000 (35 s for a megabyte).
    let config = resolveConfigText(null);
    // Measured: 0.2 s.
    expect(time(() => (config = resolveConfigText(text(12_000))))).toBeLessThan(1500);
    expect(what(config)).toEqual(refused);
  });

  it('counts aliases inside anchored values in one walk: 50 nested ones in 128 KB (review of pull request 160)', () => {
    // 50 anchored sequences, each inside the one before, and an alias of each at the end: 100 aliases, inside the
    // limit above. The library's guard against aliases that multiply walked the whole file for every alias inside an
    // anchored value: 10.8 s for these 128 KB, over a minute for a megabyte.
    const nested = (depth: number): string => {
      let open = '';
      for (let i = 0; i < depth; i++) open += `${'  '.repeat(i)}- &n${i}\n`;
      let inner = `${'  '.repeat(depth)}- &leaf 0\n`;
      for (let i = 0; i < depth - 1; i++) inner += `${'  '.repeat(depth)}- *leaf\n`;
      return `${open}${inner}`;
    };
    const uses = Array.from({ length: 50 }, (_, i) => `  - *n${i}`).join('\n');
    const filler = fill('', (i) => `f${i}: [${i}, ${i}]`, 128 * 1024 - 8192).text;
    const text = `version: 1\nspaces:\n  - docs\nnest:\n${nested(50)}${filler}uses:\n${uses}\n`;
    let config = resolveConfigText(null);
    // Measured: 0.3 s (most of it the diagnostics of the filler keys).
    expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(2500);
    expect(config.space.root).toBe('docs');
    expect(config.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
  });

  it('says aliases that multiply, and an alias inside the value it stands for, with the line; the defaults are used', () => {
    const multiply =
      'version: 1\nspaces:\n  - docs\na: &a [x, x]\nb: &b [*a, *a]\nc: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nd: [*c, *c, *c, *c, *c, *c]\n';
    const config = resolveConfigText(multiply);
    expect(config.space.root).toBe('');
    expect(config.diagnostics).toHaveLength(1);
    expect(config.diagnostics[0]).toMatchObject({
      severity: 'error',
      message: 'The config file could not be read: Excessive alias count indicates a resource exhaustion attack. The defaults are used.',
    });
    expect(typeof config.diagnostics[0]?.line).toBe('number');
    // The library hands out a value that contains itself for this one.
    expect(what(resolveConfigText('version: 1\nspaces:\n  - docs\nloop: &loop\n  - *loop\n'))).toEqual([
      ['', 'error', 'The config file could not be read: The file has an alias (*name) inside the value it stands for. The defaults are used.', 5],
    ]);
    // An alias without its anchor: the library's words, with the line, which the library does not name.
    expect(what(resolveConfigText('version: 1\nspaces:\n  - *nowhere\n'))).toEqual([
      ['', 'error', 'The config file could not be read: Unresolved alias (the anchor must be set before the alias): nowhere. The defaults are used.', 3],
    ]);
  });

  it('refuses a megabyte that is nested without end at once, with the line (second review of pull request 160)', () => {
    // The library calls itself for every level: an exception at best, and in Node the end of the process for the
    // second such text. A file of more than 64 levels is not handed to that part of the library.
    const refused = (line: number) => [
      ['', 'error', 'YAML error: The file has more than 64 levels of mappings and sequences inside one another. The defaults are used.', line],
    ];
    for (const [open, close] of [
      ['[', ''],
      ['{a: ', ''],
      ['- ', 'a'],
      ['? ', 'a\n: b'],
    ] as const) {
      const text = `version: 1\nspaces:\n  - docs\nx:\n  ${open.repeat(Math.floor((MEGABYTE - 64) / open.length))}${close}\n`;
      let config = resolveConfigText(null);
      // Measured: 15 ms.
      expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(1500);
      expect([open, config.space.root, what(config)]).toEqual([open, '', refused(5)]);
    }
    // 64 levels are read.
    const most = `version: 1\nspaces:\n  - docs\nx: ${'['.repeat(63)}${']'.repeat(63)}\n`;
    expect([resolveConfigText(most).space.root, what(resolveConfigText(most)).map((d) => d[1])]).toEqual(['docs', ['info']]);
    // And a file that is too deep is not changed by Setup or by the switch of the page order.
    expect(() => setConfigScalarInText(`version: 1\nx: ${'['.repeat(65)}\n`, ['pages', 'order'], 'alphabetical')).toThrow(GitEditError);
    expect(() => setSpacesInConfigText(`version: 1\nx: ${'['.repeat(65)}\n`, [{ name: 'Docs', root: 'docs' }])).toThrow(GitEditError);
  });

  it('refuses keys that are mappings or sequences inside one another at once, with the line (second review of pull request 160)', { timeout: 60_000 }, () => {
    // The library printed every such key with all that is in it, at every level: 10 to 25 ms for each of these lines,
    // 10 s and more for the 128 KB, minutes for a megabyte.
    const refused = [
      ['', 'error', 'The config file could not be read: The file has a key with more than 4 levels of mappings and sequences. The defaults are used.', 4],
    ];
    for (const line of [`${'? '.repeat(60)}a\n`, `${'['.repeat(60)}a${']: 1'.repeat(60)}\n`]) {
      const text = `version: 1\nspaces:\n  - docs\n${line.repeat(Math.floor((128 * 1024) / line.length))}`;
      let config = resolveConfigText(null);
      // Measured: 0.25 s, the parser's.
      expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(2500);
      expect([config.space.root, what(config)]).toEqual(['', refused]);
    }
    // Four levels are read, as before.
    const four = resolveConfigText('version: 1\nspaces:\n  - docs\n? [[[[a]]]]\n: 1\n');
    expect([four.space.root, what(four)]).toEqual(['docs', [['/[ [ [ [ a ] ] ] ]', 'info', 'Unknown key (kept).', undefined]]]);
    // A sequence as a key behind more than 100 anchors: the library made a list of all of them for every such key,
    // 11 s for this half megabyte. Measured: 1.2 s, the parser's.
    const anchored = `version: 1\nspaces:\n  - docs\n${'&a [b]: 1\n'.repeat(51_200)}`;
    let config = resolveConfigText(null);
    expect(time(() => (config = resolveConfigText(anchored)))).toBeLessThan(5000);
    expect([config.space.root, what(config)]).toEqual([
      '',
      [
        [
          '',
          'error',
          'The config file could not be read: The file has a mapping or a sequence as a key behind more than 100 anchors (&name). The defaults are used.',
          105,
        ],
      ],
    ]);
  });

  it('lists the first hundred YAML errors of a file with a mistake in every line, and that it has more', () => {
    expect(MAX_CONFIG_YAML_ERRORS).toBe(100);
    const mistakes = (lines: number) => `version: 1\n${']\n'.repeat(lines)}`;
    const few = resolveConfigText(mistakes(100));
    expect([few.diagnostics.length, few.diagnostics.every((d) => d.severity === 'error' && d.message.startsWith('YAML error: ')), few.space.root]).toEqual([
      100,
      true,
      '',
    ]);
    // 64 KB of them. The reader ends at the mistake after the hundredth (R3-16: it made an error for each before, and
    // a megabyte of the worst of them took 13 s and 2 GB), and its last error says so, with the line it stopped at.
    const TOO_MANY = 'YAML error: The file has more than 100 YAML errors and is not read to its end. The defaults are used.';
    const many = resolveConfigText(mistakes(32_000));
    expect(many.diagnostics).toHaveLength(101);
    expect(what(many)[99]).toEqual(['', 'error', expect.stringMatching(/^YAML error: Unexpected flow-seq-end token/), 101]);
    expect(what(many)[100]).toEqual(['', 'error', TOO_MANY, 102]);
    expect(what(resolveConfigText(mistakes(101)))[100]).toEqual(['', 'error', TOO_MANY, 102]);
    expect(many.repo).toEqual(DEFAULT_REPO_CONFIG);
  });

  it('counts the YAML errors that are not listed when keys written twice stand beside other mistakes', () => {
    // 5 errors of the parser and 100 of the 149 keys written twice: the first hundred of them, then how many more.
    const config = resolveConfigText(`${'a: 1\n'.repeat(150)}${']\n'.repeat(5)}`);
    expect(config.diagnostics).toHaveLength(101);
    expect(what(config)[100]).toEqual(['', 'error', '5 more YAML errors of this file are not listed.', undefined]);
    // One more than the hundred is listed itself.
    const one = resolveConfigText(`${'a: 1\n'.repeat(150)}]\n`);
    expect([one.diagnostics.length, what(one)[100]]).toEqual([101, ['', 'error', 'YAML error: Map keys must be unique. The defaults are used.', 101]]);
  });

  it('says of a second document full of mistakes that the file is not read to its end', () => {
    const config = resolveConfigText(`version: 1\n---\nk: [${'-,'.repeat(2000)}\n`);
    expect(what(config)).toEqual([['', 'error', 'YAML error: The file has more than 100 YAML errors and is not read to its end. The defaults are used.', 3]]);
    expect(config.repo).toEqual(DEFAULT_REPO_CONFIG);
  });

  it('lists the first hundred YAML warnings of a file and that it has more, and uses the file', () => {
    // A tag that no setting has is a warning of the parser for each: 200,000 of them under the megabyte.
    const config = resolveConfigText(`version: 1\nspaces:\n  - docs\nexclude: [${'!a "x/**", '.repeat(300)}"drafts/**"]\n`);
    expect(config.diagnostics).toHaveLength(101);
    expect(what(config)[0]).toEqual(['', 'warning', 'YAML warning: Unresolved tag: !a.', 4]);
    expect(what(config)[100]).toEqual(['', 'warning', 'YAML warning: The file has more than 100 YAML warnings; the others are not listed.', 4]);
    expect([config.space.root, config.repo.exclude.length]).toEqual(['docs', 301]);
  });

  it('lists the first hundred keys that no setting has, of the file and of a space, and counts the rest', () => {
    const inSpace = (n: number) => `version: 1\nspaces:\n  - name: Docs\n    root: docs\n${Array.from({ length: n }, (_, i) => `    x${i}: 0\n`).join('')}`;
    expect(MAX_CONFIG_NOTES).toBe(100);
    expect(resolveConfigText(inSpace(100)).diagnostics).toHaveLength(100);
    const one = resolveConfigText(inSpace(101));
    expect([one.diagnostics.length, what(one)[99], what(one)[100]]).toEqual([
      101,
      ['/spaces/0/x99', 'info', 'Unknown key (ignored).', 104],
      ['', 'info', '1 more note of this file is not listed.', undefined],
    ]);
    // A megabyte holds 75,000 of them in one space. Problems are all said, before and behind the notes.
    const many = resolveConfigText(`${inSpace(5000)}pages:\n  order: sideways\nk: 0\n`);
    expect(many.space).toEqual({ name: 'Docs', root: 'docs' });
    expect(many.diagnostics).toHaveLength(102);
    expect(what(many).filter((d) => d[1] !== 'info')).toEqual([
      ['/pages/order', 'warning', 'Expected one of "alphabetical", "frontmatter", "orderFile"; using the default.', 5006],
    ]);
    expect(what(many)[101]).toEqual(['', 'info', '4,901 more notes of this file are not listed.', undefined]);
  });

  it('refuses a file with a long %TAG line at that line, at once (R3-17)', () => {
    // Every tag written with the handle gets the whole prefix as its name: 64 KB with a third of it as the prefix
    // took one to two minutes, a megabyte with a prefix of 16,000 characters 11 s and more than 2 GB.
    const size = 48 * 1024;
    const prefix = Math.floor(size / 3);
    const tags = Array.from({ length: Math.floor((size - prefix - 60) / 7) }, (_, i) => `!e!${i.toString(36).padStart(3, '0')},`);
    const text = `# Settings\n%TAG !e! tag:${'A'.repeat(prefix)}\n--- {version: 1, exclude: [${tags.join('')}]}\n`;
    let config = resolveConfigText(null);
    // Before: 21 to 29 s for these 48 KB. Measured now: 60 ms.
    expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(2500);
    expect(what(config)).toEqual([
      [
        '',
        'error',
        'YAML error: The file has directives (lines that start with %) of more than 1,024 characters for one document and is not read past them. The defaults are used.',
        2,
      ],
    ]);
    expect(config.repo).toEqual(DEFAULT_REPO_CONFIG);
  });

  it('refuses a file with thousands of %TAG lines at the one that is too many, at once (R3-17)', () => {
    // Where the YAML library prints a key that is a sequence, it looks through all handles for every tagged value
    // in the key. Before: 9 s for these 100 KB, and four times that for twice the file. Measured now: 0.1 s.
    const handles = Array.from({ length: 6000 }, (_, i) => `%TAG !${i.toString(36).padStart(2, '0')}! p\n`).join('');
    const text = `${handles}--- {version: 1, [${'!x a,'.repeat(6000)}]: 1}\n`;
    let config = resolveConfigText(null);
    expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(2500);
    // 93 lines of 11 characters are 1,023: the next one is not read.
    expect(what(config)).toEqual([
      [
        '',
        'error',
        'YAML error: The file has directives (lines that start with %) of more than 1,024 characters for one document and is not read past them. The defaults are used.',
        94,
      ],
    ]);
    expect(config.repo).toEqual(DEFAULT_REPO_CONFIG);
    // With 93 of them the file is read: the key that no setting has is a note.
    const fits = `${handles.slice(0, 93 * 12)}--- {version: 1, [!x a]: 1}\n`;
    expect(what(resolveConfigText(fits)).map(([, severity]) => severity)).not.toContain('error');
  });

  it('refuses a file whose %TAG line stands before thousands of tags in keys, at once (review of R3-17)', { timeout: 60_000 }, () => {
    // Where the YAML library prints a key that is a sequence, it writes the handle out for every tag in the key, and
    // the engine tells names of more than 16,383 characters apart by their length alone: behind a handle of 1,010
    // characters these 3,000 keys of 17 tags, each printed with 17,294 characters, took 8 s (256 KB: one minute, a
    // megabyte: 20 minutes), and a megabyte of `[!,!,…]` as one key 7 s and 2.8 GB, with a key of 508 MB for the
    // window. Measured now: 0.3 s.
    const handle = `%TAG ${'H'.repeat(1010)} !\n`;
    const printed = Array.from({ length: 3000 }, (_, i) => `[${'!,'.repeat(16)}!${i.toString(36).padStart(3, '0')}]: 1,`).join('');
    const text = `# Settings\n${handle}--- {version: 1, ${printed}}\n`;
    const refused = [
      '',
      'error',
      'YAML error: The file has directives (lines that start with %) of more than 1,000,000 characters, counted for every document and every tag they apply to, and is not read to its end. The defaults are used.',
      3,
    ];
    let config = resolveConfigText(null);
    expect(time(() => (config = resolveConfigText(text)))).toBeLessThan(2500);
    expect(what(config)).toEqual([refused]);
    expect(config.repo).toEqual(DEFAULT_REPO_CONFIG);
    // The 1,017 characters of that line may stand before 982 tags: the key that no setting has is a note then, and
    // the text it is kept under has the handle 982 times. One tag more is not read.
    const one = (tags: number): string => `# Settings\n${handle}--- {version: 1, [${'!,'.repeat(tags)}]: 1}\n`;
    const fits = resolveConfigText(one(982));
    expect(fits.diagnostics.map((d) => [d.pointer.length, d.severity, d.message])).toEqual([[MAX_CONFIG_SAID + 1, 'info', 'Unknown key (kept).']]);
    const kept = Object.keys(fits.repo).filter((key) => key.length > 1000);
    expect(kept.map((key) => key.split('H'.repeat(1010)).length - 1)).toEqual([982]);
    expect(what(resolveConfigText(one(983)))).toEqual([refused]);
  });

  it('changes a config of 20,000 keys without holding every key against every other', () => {
    // Before: 3.3 s in the parser for each of the two.
    const text = `version: 1\n${keys(20_000)}\npages:\n  order: alphabetical\n`;
    let spaces = '';
    let order = '';
    // Measured: 0.2 s each.
    expect(time(() => (spaces = setSpacesInConfigText(text, [{ name: 'Docs', root: 'docs' as RelPath }])))).toBeLessThan(1500);
    expect(time(() => (order = setConfigScalarInText(text, ['pages', 'order'], 'orderFile')))).toBeLessThan(1500);
    expect(spaces).toBe(text.replace('version: 1\n', 'version: 1\n\nspaces:\n  - name: Docs\n    root: docs\n\n'));
    expect(order).toBe(text.replace('order: alphabetical', 'order: orderFile'));
    // A key written twice is still no valid config to change.
    expect(() => setSpacesInConfigText('version: 1\nversion: 1\n', [{ name: 'Docs', root: 'docs' as RelPath }])).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(() => setConfigScalarInText('pages: {}\npages: {}\n', ['pages', 'order'], 'orderFile')).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});

describe('how long what is said about .gitedit/config.yml can be (R3-16)', () => {
  // A message quoted a value whole, and a file may name one value in a hundred places: a megabyte text as the root
  // of 99 spaces gave 101 diagnostics of 583 MB, which go to the window with the config.
  const lengths = (config: ResolvedConfig): number[] => config.diagnostics.map((d) => d.message.length + d.pointer.length);
  const sum = (numbers: readonly number[]): number => numbers.reduce((a, b) => a + b, 0);

  it('is 80 characters of a value and 200 of a line or a pointer', () => {
    expect([MAX_CONFIG_QUOTED, MAX_CONFIG_SAID]).toEqual([80, 200]);
  });

  it('quotes the start of a text that 99 spaces name as their root, not all of it', () => {
    // 20,000 control characters (six characters each when written out), named 100 times: 12 MB of messages before.
    const long = `../${'\u0001'.repeat(20_000)}`;
    const config = resolveConfigText(`version: &a "${long}"\nspaces:\n${Array.from({ length: 99 }, (_, i) => `  - {name: n${i}, root: *a}\n`).join('')}`);
    expect(config.diagnostics).toHaveLength(101);
    expect(Math.max(...lengths(config))).toBeLessThan(600);
    expect(sum(lengths(config))).toBeLessThan(60_000);
    const quoted = JSON.stringify(`${long.slice(0, MAX_CONFIG_QUOTED)}…`);
    expect(what(config)[0]).toEqual(['/version', 'warning', `Unsupported config version ${quoted}; reading it as version 1.`, 1]);
    expect(what(config)[1]).toEqual(['/spaces/0/root', 'warning', `The docs root ${quoted} is not a folder inside the repository; the space is ignored.`, 3]);
    expect(what(config)[100]).toEqual(['/spaces', 'warning', 'No valid space is defined; using the repository root.', 2]);
  });

  it('names a list or a mapping by what it is, and writes a short value out as before', () => {
    const config = resolveConfigText(
      'version: [1, 2]\nspaces:\n  - {name: a, root: [x, y]}\n  - {name: b, root: {x: 1}}\n  - {name: c, root: 5}\n  - {name: d, root: "../up"}\n  - {name: e, root: docs}\n',
    );
    expect(what(config)).toEqual([
      ['/version', 'warning', 'Unsupported config version a list; reading it as version 1.', 1],
      ['/spaces/0/root', 'warning', 'The docs root a list is not a folder inside the repository; the space is ignored.', 3],
      ['/spaces/1/root', 'warning', 'The docs root a mapping is not a folder inside the repository; the space is ignored.', 4],
      ['/spaces/2/root', 'warning', 'The docs root 5 is not a folder inside the repository; the space is ignored.', 5],
      ['/spaces/3/root', 'warning', 'The docs root "../up" is not a folder inside the repository; the space is ignored.', 6],
    ]);
    // A text of exactly 80 characters is written out whole; one of 81 has its first 80 and the sign that it goes on.
    for (const [length, quoted] of [
      [MAX_CONFIG_QUOTED, 'v'.repeat(MAX_CONFIG_QUOTED)],
      [MAX_CONFIG_QUOTED + 1, `${'v'.repeat(MAX_CONFIG_QUOTED)}…`],
    ] as const) {
      expect(what(resolveConfigText(`version: ${'v'.repeat(length)}\n`))).toEqual([
        ['/version', 'warning', `Unsupported config version "${quoted}"; reading it as version 1.`, 1],
      ]);
    }
    expect(what(resolveConfigText('version: 2\n'))).toEqual([['/version', 'warning', 'Unsupported config version 2; reading it as version 1.', 1]]);
    expect(what(resolveConfigText('version: "1"\n'))).toEqual([['/version', 'warning', 'Unsupported config version "1"; reading it as version 1.', 1]]);
  });

  it('quotes the start of a long name of a space and of a long path', () => {
    const name = 'N'.repeat(5000);
    const path = `../${'p'.repeat(5000)}`;
    const config = resolveConfigText(`spaces:\n  - {name: ${name}, root: a}\n  - {name: ${name}, root: b}\npages:\n  templatesDir: ${path}\n`);
    expect(what(config)).toEqual([
      ['/spaces/1/name', 'warning', `Space "${'N'.repeat(MAX_CONFIG_QUOTED)}…" is defined twice; the second one is ignored.`, 3],
      ['/pages/templatesDir', 'warning', `"${path.slice(0, MAX_CONFIG_QUOTED)}…" is not a path inside the repository; using the default.`, 5],
    ]);
    // The space has its whole name: only the message is short.
    expect(config.space).toEqual({ name, root: 'a' });
  });

  it('ends a pointer after 200 characters of a long key, with the line of the key', () => {
    // (A key of a mapping written in one line may have 1,024 characters.)
    const key = 'k'.repeat(1000);
    const config = resolveConfigText(`version: 1\n${key}: 1\nspaces:\n  - name: Docs\n    root: docs\n    ${key}: 2\n`);
    expect(what(config)).toEqual([
      [`/${'k'.repeat(MAX_CONFIG_SAID - 1)}…`, 'info', 'Unknown key (kept).', 2],
      [`/spaces/0/${'k'.repeat(MAX_CONFIG_SAID - 10)}…`, 'info', 'Unknown key (ignored).', 6],
    ]);
    // A key that is just short enough is whole, and a pair of surrogates at the end is not cut in two.
    const fits = 'k'.repeat(MAX_CONFIG_SAID - 1);
    const pair = `${'k'.repeat(MAX_CONFIG_SAID - 2)}\u{1F600}`;
    expect(what(resolveConfigText(`${fits}: 1\n`))).toEqual([[`/${fits}`, 'info', 'Unknown key (kept).', 1]]);
    expect(what(resolveConfigText(`${pair}: 1\n`))).toEqual([[`/${'k'.repeat(MAX_CONFIG_SAID - 2)}…`, 'info', 'Unknown key (kept).', 1]]);
    // And for a config that is not read from a text.
    expect(mergeWithDefaults({ [key]: 1 }).diagnostics).toEqual([
      { severity: 'info', pointer: `/${'k'.repeat(MAX_CONFIG_SAID - 1)}…`, message: 'Unknown key (kept).' },
    ]);
  });

  it('says the first 200 characters of a line of the YAML reader', () => {
    // A warning that names a tag, and an error that names one.
    const tag = `tag:${'T'.repeat(5000)}`;
    const warned = resolveConfigText(`version: 1\nexclude: [!<${tag}> "x/**"]\n`);
    expect(what(warned)).toEqual([['', 'warning', `YAML warning: ${`Unresolved tag: ${tag}`.slice(0, MAX_CONFIG_SAID)}…`, 2]]);
    expect(warned.repo.exclude).toEqual(['x/**']);
    const refused = resolveConfigText(`version: 1\nexclude: [!e!${'x'.repeat(5000)} "x/**"]\n`);
    expect(what(refused)).toEqual([
      ['', 'error', `YAML error: ${`Could not resolve tag: !e!${'x'.repeat(5000)}`.slice(0, MAX_CONFIG_SAID)}… The defaults are used.`, 2],
    ]);
    // A short line is a sentence as before.
    expect(what(resolveConfigText('version: 1\nexclude: [!a "x/**"]\n'))).toEqual([['', 'warning', 'YAML warning: Unresolved tag: !a.', 2]]);
  });
});

describe('pages.folderPageFiles in the page tree (P4)', () => {
  const file = (path: string): TreeInputFile => ({ path: path as RelPath, oid: null, status: null });
  const withNames = (folderPageFiles: readonly string[]): ResolvedConfig => {
    const base = resolveConfigText(null);
    return { ...base, repo: { ...base.repo, pages: { ...base.repo.pages, folderPageFiles } } };
  };
  const files = Array.from({ length: 2000 }, (_, i) => file(`part-${i % 200}/${i < 200 ? 'index' : i < 300 ? 'README' : `page-${i}`}.md`));

  it('builds the tree as fast with 50,000 names in a config that no limit cut as with two', () => {
    // Before: every name was held against every file of every folder, 5 s for this tree.
    const many = withNames(['README.md', ...Array.from({ length: 50_000 }, (_, i) => `n${i}.md`), 'index.md']);
    let tree = buildTree(files, new Map(), withNames(['README.md', 'index.md']), new Map());
    const two = [...tree.nodes.values()].map((n) => [n.id, n.kind, n.pagePath, n.warnings]);
    // Measured: 20 ms.
    expect(time(() => (tree = buildTree(files, new Map(), many, new Map())))).toBeLessThan(1500);
    expect([...tree.nodes.values()].map((n) => [n.id, n.kind, n.pagePath, n.warnings])).toEqual(two);
    // README.md comes before index.md: the hundred folders that have both show README.md and say so.
    expect(tree.nodes.get('part-0/')).toMatchObject({ kind: 'folderPage', pagePath: 'part-0/README.md', warnings: [{ code: 'multiple-folder-page-files' }] });
    expect(tree.nodes.get('part-150/')).toMatchObject({ kind: 'folderPage', pagePath: 'part-150/index.md', warnings: [] });
  });

  it('takes a name that is listed twice once: a folder page is not said to clash with itself', () => {
    const tree = buildTree([file('guide/README.md'), file('guide/a.md')], new Map(), withNames(['README.md', 'readme.md', 'index.md']), new Map());
    expect(tree.nodes.get('guide/')).toMatchObject({ kind: 'folderPage', pagePath: 'guide/README.md', warnings: [] });
  });
});
