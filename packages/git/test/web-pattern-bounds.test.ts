/**
 * What an ignore or attributes file of a repository can cost the web engine (`ignore.ts`, `attributes.ts`,
 * `path-pattern.ts`, `wildmatch.ts`; the review of the round 3 fixes, P5): the bounds on a file and a line, and the
 * time and memory for the shapes the review measured. A reader without its bounds fails these, it does not hang: every
 * loop stops asking once its time limit has passed. The limits are several times what the readers take (the figures
 * in the comments, from a shared machine with four cores).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAttributeReader, MAX_ATTRIBUTES_FILE_BYTES, needsFilter } from '../src/web/attributes';
import { createIsoGitFs, type IsoGitFs } from '../src/web/fs';
import { createIgnoreReader, ignoreReaderOf, MAX_IGNORE_FILE_BYTES, MAX_IGNORE_LINE_BYTES } from '../src/web/ignore';
import { compileWildmatch } from '../src/web/wildmatch';
import { cleanupTempDirs, createTestFileSystem, git, isolatedGitEnv, tempDir, writeFiles } from './helpers/node';

beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  await cleanupTempDirs();
});

const utf8 = new TextEncoder();
const MEGABYTE = 1024 * 1024;

/**
 * Asks about each item and returns the milliseconds that took. No further item is asked about once `limit` has passed,
 * so the expectation on the time fails soon after the limit, however slow the reader is.
 */
async function timed<T>(items: readonly T[], limit: number, ask: (item: T) => unknown): Promise<number> {
  const start = performance.now();
  for (const item of items) {
    await ask(item);
    if (performance.now() - start > limit) break;
  }
  return performance.now() - start;
}

/** 300 new pages in 85 folders, as the review's measurement had them. */
const NEW_PAGES = Array.from({ length: 300 }, (_, i) => `docs/guides/part-${i % 17}/section-${i % 5}/a-new-page-about-something-${i}.md`);

const ignoreReader = (files: Record<string, string>) => createIgnoreReader(async (p) => files[p] ?? null);

describe('the memory of the readers for a megabyte of sets (P5)', () => {
  // First in this file, and the readers are kept: memory that is given back while a test runs would hide what it took.
  const kept: unknown[] = [];

  // Without the bounds: 70 MB of tables (256 bytes for each set) and 0.9 s before the first answer. With them: 2.4 MB
  // (the megabyte of the file as bytes, and the matchers of the lines the name reached) and 40 ms.
  it('.gitignore: 524 lines of 500 times `[ab]`', { timeout: 60_000 }, async () => {
    const text = Array.from({ length: 524 }, () => '[ab]'.repeat(500)).join('\n');
    expect(text.length).toBeGreaterThan(MEGABYTE - 2100);
    expect(text.length).toBeLessThanOrEqual(MEGABYTE);
    const before = process.memoryUsage().arrayBuffers;
    const start = performance.now();
    const isIgnored = ignoreReader({ '.gitignore': text });
    kept.push(isIgnored);
    expect(await isIgnored('docs/guide/a-new-page.md', 'file')).toBe(false);
    expect(await isIgnored(`docs/guide/${'ab'.repeat(250)}`, 'file')).toBe(true);
    const ms = performance.now() - start;
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(12 * MEGABYTE);
    expect(ms).toBeLessThan(500);
  });

  // Without the bounds: 66 MB of tables. With them: 3 MB.
  it('.gitattributes: 520 lines of 500 times `[ab]`', { timeout: 60_000 }, async () => {
    const text = Array.from({ length: 520 }, () => `${'[ab]'.repeat(500)} text`).join('\n');
    expect(text.length).toBeGreaterThan(MEGABYTE - 6000);
    expect(text.length).toBeLessThanOrEqual(MEGABYTE);
    const before = process.memoryUsage().arrayBuffers;
    const read = createAttributeReader(async (p) => (p === '.gitattributes' ? text : null));
    kept.push(read);
    expect(await read('docs/guide/a-new-page.md')).toEqual({});
    expect(await read(`docs/guide/${'ab'.repeat(250)}`)).toEqual({ text: true });
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(12 * MEGABYTE);
  });
});

describe('the bounds of the ignore reader (P5)', () => {
  it('has a megabyte for a file and 4,096 bytes for a line', () => {
    expect(MAX_IGNORE_FILE_BYTES).toBe(MEGABYTE);
    expect(MAX_IGNORE_LINE_BYTES).toBe(4096);
  });

  it('does not use a line of more than 4,096 bytes, where git has no bound', async () => {
    // 4,096 and 4,097 bytes: 1,365 sets of one letter, then one or two plain letters.
    for (const [tail, used] of [
      ['a', true],
      ['aa', false],
    ] as const) {
      const line = `${'[a]'.repeat(1365)}${tail}`;
      const name = 'a'.repeat(1365 + tail.length);
      const isIgnored = ignoreReader({ '.gitignore': `*.log\n${line}\n` });
      expect(await isIgnored(name, 'file'), `${line.length} bytes`).toBe(used);
      expect(await isIgnored('a.log', 'file'), 'the other line').toBe(true);
      // git ignores the name with either line.
      const dir = tempDir();
      git(dir, ['init', '-q', '-b', 'main']);
      writeFiles(dir, { '.gitignore': `${line}\n` });
      expect(git(dir, ['check-ignore', '--no-index', '-z', '--stdin'], { input: `${name}\0` }), `${line.length} bytes, git`).toBe(`${name}\0`);
    }
  });

  it('ignores nothing because of a line it does not use: a long line with `!` takes every path back in', async () => {
    const long = 'x'.repeat(4097);
    const withShort = ignoreReader({ '.gitignore': '*.log\n!x\n' });
    const withLong = ignoreReader({ '.gitignore': `*.log\n!${long}\n*.tmp\n` });
    expect(await withShort('a.log', 'file')).toBe(true);
    // The long line may have been `!*.log`: nothing above it is ignored, the lines after it count as before.
    expect(await withLong('a.log', 'file')).toBe(false);
    expect(await withLong('a.tmp', 'file')).toBe(true);
  });

  it('uses a file of a megabyte and not a larger one, which then ignores nothing below its folder', async () => {
    const fill = (bytes: number, lines: string) => `${'#'.repeat(bytes - lines.length - 1)}\n${lines}`;
    for (const [bytes, used] of [
      [MEGABYTE, true],
      [MEGABYTE + 1, false],
    ] as const) {
      const nested = fill(bytes, '*.tmp\n');
      expect(utf8.encode(nested).length).toBe(bytes);
      const isIgnored = ignoreReader({ '.gitignore': '*.log\n', 'big/.gitignore': nested });
      expect(await isIgnored('big/a.tmp', 'file'), `${bytes} bytes: its own line`).toBe(used);
      // The file may have held `!*.log`: a line of the file above it no longer ignores a path below the folder.
      expect(await isIgnored('big/a.log', 'file'), `${bytes} bytes: the line above`).toBe(used);
      expect(await isIgnored('a.log', 'file')).toBe(true);
    }
  });

  it('asks the file system for one byte more than a megabyte of each ignore file', async () => {
    const asked: [string, unknown][] = [];
    const fs = {
      promises: {
        readFile: async (path: string, o?: unknown) => {
          asked.push([path, o]);
          if (path === '/repo/.gitignore') return utf8.encode('*.log\n');
          if (path === '/repo/.git/info/exclude') return utf8.encode('*.bak\n');
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
        },
      },
    } as unknown as IsoGitFs;
    const isIgnored = await ignoreReaderOf({ fs, dir: '/repo', gitdir: '/repo/.git' });
    expect(await isIgnored('docs/a.log', 'file')).toBe(true);
    expect(await isIgnored('docs/a.bak', 'file')).toBe(true);
    expect(await isIgnored('docs/a.md', 'file')).toBe(false);
    const ignoreFiles = asked.filter(([path]) => typeof path === 'string' && (path.endsWith('.gitignore') || path.endsWith('/exclude')));
    expect(ignoreFiles.map(([path]) => path).sort()).toEqual(['/repo/.git/info/exclude', '/repo/.gitignore', '/repo/docs/.gitignore']);
    expect(ignoreFiles.map(([, o]) => o)).toEqual([{ maxBytes: MEGABYTE + 1 }, { maxBytes: MEGABYTE + 1 }, { maxBytes: MEGABYTE + 1 }]);
  });

  it('reads no more of a file than it is asked for, on a real folder', async () => {
    const dir = tempDir('gebounds-');
    writeFiles(dir, { 'long.txt': 'x'.repeat(5000), 'short.txt': 'abc' });
    const fs = createIsoGitFs(await createTestFileSystem(dir));
    expect(await fs.promises.readFile('/long.txt', { maxBytes: 1000 })).toHaveLength(1000);
    expect(await fs.promises.readFile('/short.txt', { maxBytes: 1000 })).toEqual(utf8.encode('abc'));
    expect(await fs.promises.readFile('/short.txt', { maxBytes: 2, encoding: 'utf8' })).toBe('ab');
    await expect(fs.promises.readFile('/none.txt', { maxBytes: 1000 })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('the time and memory of the ignore reader for the shapes of the review (P5)', () => {
  // Without the bounds: 0.95 s for each new file (the reader), and for each path (the matcher). With them: 0 and 2 ms.
  it('a megabyte of `**` and a slash in one line', { timeout: 60_000 }, async () => {
    const line = `${'**/'.repeat(349_520)}x`;
    expect(line.length).toBe(MEGABYTE - 15);
    const isIgnored = ignoreReader({ '.gitignore': `${line}\n*.log\n` });
    const ignored: string[] = [];
    const inReader = await timed([...NEW_PAGES.slice(0, 5), 'docs/x', 'docs/a.log'], 400, async (p) => {
      if (await isIgnored(p, 'file')) ignored.push(p);
    });
    // The line is longer than the reader's bound: not used, so `docs/x` (which it names) is listed.
    expect(ignored).toEqual(['docs/a.log']);
    expect(inReader).toBeLessThan(400);

    // The matcher by itself takes the run for one `**` part, and still matches what the line says.
    const matcher = compileWildmatch(utf8.encode(line), { pathname: true, ignoreCase: false });
    const matched: string[] = [];
    const inMatcher = await timed([...NEW_PAGES.slice(0, 5), 'x', 'docs/guides/x', 'docs/guides/xy'], 400, (p) => {
      if (matcher(utf8.encode(p))) matched.push(p);
    });
    expect(matched).toEqual(['x', 'docs/guides/x']);
    expect(inMatcher).toBeLessThan(400);
  });

  // Without the cheap cases: 43 ms for each new file, 13 s for the 300. With them: about 1 ms each, 0.3 s.
  it.each([
    ['plain names', (i: number) => `name-${i}.txt`, ['docs/name-0.txt', 'docs/guides/name-49999.txt'], ['docs/name-50000.txt', 'docs/aname-7.txt']],
    ['`*.ext`', (i: number) => `*.ext${i}`, ['docs/a.ext0', 'docs/guides/.ext49999'], ['docs/a.ext50000', 'docs/a.ext7x', 'docs/a.ex7']],
    ['a plain start and wildcards', (i: number) => `/build${i}/**/*.tmp`, ['build7/a.tmp', 'build49999/x/y/a.tmp'], ['build7/a.md', 'docs/build7/a.tmp']],
  ] as const)('50,000 lines of %s and 300 new files', { timeout: 60_000 }, async (_name, line, ignoredOnes, others) => {
    const isIgnored = ignoreReader({ '.gitignore': Array.from({ length: 50_000 }, (_, i) => line(i)).join('\n') });
    const ignored: string[] = [];
    const ms = await timed([...NEW_PAGES, ...ignoredOnes, ...others], 3000, async (p) => {
      if (await isIgnored(p, 'file')) ignored.push(p);
    });
    expect(ignored).toEqual(ignoredOnes);
    expect(ms).toBeLessThan(3000);
  });

  // Without the cheap cases and with a call for each folder: 1.1 s. With them: 70 ms.
  it('200 lines in the ignore file of each of 60 folders, one in the other', { timeout: 60_000 }, async () => {
    const files: Record<string, string> = {};
    const parts: string[] = [];
    for (let depth = 0; depth < 60; depth++) {
      files[depth === 0 ? '.gitignore' : `${parts.join('/')}/.gitignore`] = Array.from({ length: 200 }, (_, i) => `*.x${depth}-${i}`).join('\n');
      parts.push(`d${depth}`);
    }
    const deepest = parts.join('/');
    const isIgnored = createIgnoreReader(async (p) => files[p] ?? null);
    const ignored: string[] = [];
    const ms = await timed(
      [...Array.from({ length: 300 }, (_, i) => `${deepest}/new-${i}.md`), `${deepest}/a.x0-199`, `${deepest}/a.x59-0`, 'a.x1-0'],
      500,
      async (p) => {
        if (await isIgnored(p, 'file')) ignored.push(p);
      },
    );
    // A file counts for the paths below its folder only: `a.x1-0` is above the file that names it.
    expect(ignored).toEqual([`${deepest}/a.x0-199`, `${deepest}/a.x59-0`]);
    expect(ms).toBeLessThan(500);
  });
});

describe('the bounds of the attributes reader (P5)', () => {
  const attributeReader = (files: Record<string, string>) => createAttributeReader(async (p) => files[p] ?? null);

  it('answers "not known" below an attributes file of more than a megabyte, and never "no filter"', async () => {
    expect(MAX_ATTRIBUTES_FILE_BYTES).toBe(MEGABYTE);
    const fill = (bytes: number, lines: string) => `${'#'.repeat(bytes - lines.length - 1)}\n${lines}`;
    for (const [bytes, used] of [
      [MEGABYTE, true],
      [MEGABYTE + 1, false],
    ] as const) {
      const read = attributeReader({ 'big/.gitattributes': fill(bytes, '*.psd filter=lfs\n'), '.gitattributes': '*.key filter=git-crypt\n' });
      expect(needsFilter(await read('big/a.psd')), `${bytes} bytes: its own line`).toBe(used ? 'lfs' : 'unknown');
      expect(needsFilter(await read('big/sub/a.md')), `${bytes} bytes: a path no line names`).toBe(used ? null : 'unknown');
      // Outside the folder of the large file nothing changes.
      expect(needsFilter(await read('a.md'))).toBeNull();
      expect(needsFilter(await read('a.key'))).toBe('filter');
    }
    // Bytes, not characters: 400,000 times `ä` are 800,000 bytes and under the bound, 600,000 are over it.
    for (const [count, used] of [
      [400_000, true],
      [600_000, false],
    ] as const) {
      const read = attributeReader({ '.gitattributes': `# ${'ä'.repeat(count)}\n*.psd filter=lfs\n` });
      expect(needsFilter(await read('a.md')), `${count} times ä`).toBe(used ? null : 'unknown');
    }
  });

  it('answers "not known" where an attributes file could not be read', async () => {
    const read = createAttributeReader(async (p) => {
      if (p === 'locked/.gitattributes') throw new Error('EACCES');
      return p === '.gitattributes' ? '*.psd filter=lfs\n' : null;
    });
    expect(needsFilter(await read('locked/a.md'))).toBe('unknown');
    expect(needsFilter(await read('locked/a.psd'))).toBe('unknown');
    expect(needsFilter(await read('open/a.md'))).toBeNull();
    expect(needsFilter(await read('open/a.psd'))).toBe('lfs');
  });

  // Without the cheap cases: 39 ms for each file, 11.7 s for the 300. With them: about 1.5 ms each, 0.45 s.
  it('50,000 lines and 300 files', { timeout: 60_000 }, async () => {
    const read = attributeReader({ '.gitattributes': Array.from({ length: 50_000 }, (_, i) => `*.ext${i} -text`).join('\n') });
    const binary: string[] = [];
    const ms = await timed([...NEW_PAGES, 'docs/a.ext0', 'docs/a.ext49999', 'docs/a.ext50000'], 4000, async (p) => {
      const attributes = await read(p);
      expect(attributes.unknown).toBeUndefined();
      if (attributes.text === false) binary.push(p);
    });
    expect(binary).toEqual(['docs/a.ext0', 'docs/a.ext49999']);
    expect(ms).toBeLessThan(4000);
  });
});
