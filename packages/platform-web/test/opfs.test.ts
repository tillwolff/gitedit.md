import { describe, expect, it } from 'vitest';
import { GitEditError, type FileSystem } from '@gitedit/platform';
import { createOpfsFileSystem, toFsError } from '../src/opfs';
import { MemDir } from '../src/testing';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof GitEditError ? e.code : `not a GitEditError: ${String(e)}`;
  }
};
const all = async (it: AsyncIterable<string>) => {
  const out: string[] = [];
  for await (const p of it) out.push(p);
  return out;
};

function setup(o: { move?: boolean } = {}): { fs: FileSystem; root: MemDir } {
  const root = new MemDir('', { move: o.move ?? true });
  return { fs: createOpfsFileSystem(root), root };
}

describe('createOpfsFileSystem (the working tree in the browser, PAL FileSystem)', () => {
  it('writes and reads bytes exactly, creating folders with mkdirp', async () => {
    const { fs } = setup();
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x0d, 0x0a, 0x00, 0xff]);
    const st = await fs.writeFile('docs/guides/deploy.md', bytes, { mkdirp: true });
    expect(st).toMatchObject({ path: 'docs/guides/deploy.md', kind: 'file', size: 8 });
    expect(await fs.readFile('docs/guides/deploy.md')).toEqual(bytes);
    expect(await fs.stat('docs/guides')).toMatchObject({ kind: 'dir' });
    expect(await fs.stat('docs/missing.md')).toBeNull();
    expect(await code(fs.writeFile('other/a.md', bytes))).toBe('NOT_FOUND');
  });

  it('refuses paths that are not canonical RelPaths', async () => {
    const { fs } = setup();
    for (const p of ['../x', '/abs', 'a//b', './a', 'a/', 'C:/x', 'a\\b']) expect(await code(fs.stat(p))).toMatch(/INVALID_PATH|OUTSIDE_WORKSPACE/);
  });

  it('checks ifMtime before and right before the commit (optimistic locking, D-36)', async () => {
    const { fs } = setup();
    const first = await fs.writeFile('a.md', enc('one'));
    expect(await code(fs.writeFile('a.md', enc('x'), { ifMtime: null }))).toBe('CONFLICT');
    expect(await code(fs.writeFile('a.md', enc('x'), { ifMtime: first.mtimeMs - 1 }))).toBe('CONFLICT');
    const second = await fs.writeFile('a.md', enc('two'), { ifMtime: first.mtimeMs });
    expect(second.mtimeMs).toBeGreaterThan(first.mtimeMs);
    expect(dec(await fs.readFile('a.md'))).toBe('two');
    expect(await code(fs.writeFile('new.md', enc('x'), { ifMtime: 5 }))).toBe('CONFLICT');
    await fs.writeFile('new.md', enc('x'), { ifMtime: null });
  });

  it('keeps the old bytes when a write is cancelled', async () => {
    const { fs } = setup();
    await fs.writeFile('a.md', enc('old'));
    const ctl = new AbortController();
    ctl.abort();
    expect(await code(fs.writeFile('a.md', enc('new'), { signal: ctl.signal }))).toBe('CANCELLED');
    expect(dec(await fs.readFile('a.md'))).toBe('old');
    // A new file that could not be written does not stay behind empty.
    expect(await code(fs.writeFile('b.md', enc('new'), { signal: ctl.signal }))).toBe('CANCELLED');
    expect(await fs.stat('b.md')).toBeNull();
  });

  it('lists folders sorted by name and walks depth-first, with ignore and includeDirs', async () => {
    const { fs } = setup();
    for (const p of ['b.md', 'a/z.md', 'a/b/c.md', '.git/HEAD', 'A.md']) await fs.writeFile(p, enc(p), { mkdirp: true });
    expect(await fs.readDir('')).toEqual([
      { name: '.git', kind: 'dir' },
      { name: 'A.md', kind: 'file' },
      { name: 'a', kind: 'dir' },
      { name: 'b.md', kind: 'file' },
    ]);
    expect(await all(fs.walk('', { ignore: (p) => p === '.git' }))).toEqual(['A.md', 'a/b/c.md', 'a/z.md', 'b.md']);
    expect(await all(fs.walk('a', { includeDirs: true }))).toEqual(['a/b', 'a/b/c.md', 'a/z.md']);
    expect(await code(fs.readDir('b.md'))).toBe('INVALID_ARGUMENT');
    expect(await code(fs.readDir('nope'))).toBe('NOT_FOUND');
  });

  it('reads many files, cut at maxBytes, leaving out missing ones', async () => {
    const { fs } = setup();
    await fs.writeFile('a.md', enc('abcdef'));
    await fs.writeFile('b.md', enc('xy'));
    const got = await fs.readMany(['a.md', 'missing.md', 'b.md'], { maxBytes: 3 });
    expect([...got].map(([p, b]) => [p, dec(b)])).toEqual([
      ['a.md', 'abc'],
      ['b.md', 'xy'],
    ]);
  });

  it.each([true, false])('renames files (move available: %s) and folders, refusing to overwrite unless asked', async (move) => {
    const { fs } = setup({ move });
    await fs.writeFile('docs/a.md', enc('A'), { mkdirp: true });
    await fs.writeFile('docs/b.md', enc('B'));
    await fs.writeFile('docs/sub/c.md', enc('C'), { mkdirp: true });
    expect(await code(fs.rename('docs/a.md', 'docs/b.md'))).toBe('ALREADY_EXISTS');
    await fs.rename('docs/a.md', 'docs/b.md', { overwrite: true });
    expect(dec(await fs.readFile('docs/b.md'))).toBe('A');
    expect(await fs.stat('docs/a.md')).toBeNull();
    await fs.rename('docs/b.md', 'Docs/B.md');
    expect(dec(await fs.readFile('Docs/B.md'))).toBe('A');
    await fs.rename('docs', 'guides');
    expect(await all(fs.walk(''))).toEqual(['Docs/B.md', 'guides/sub/c.md']);
    expect(await code(fs.rename('guides', 'guides/inner'))).toBe('INVALID_ARGUMENT');
    expect(await code(fs.rename('Docs/B.md', 'guides'))).toBe('ALREADY_EXISTS');
    expect(await code(fs.rename('Docs/B.md', 'guides', { overwrite: true }))).toBe('INVALID_ARGUMENT');
    expect(await code(fs.rename('missing.md', 'x.md'))).toBe('NOT_FOUND');
  });

  it('creates and removes folders and files', async () => {
    const { fs } = setup();
    expect(await code(fs.mkdir('a/b'))).toBe('NOT_FOUND');
    await fs.mkdir('a/b', { recursive: true });
    await fs.mkdir('a/b');
    await fs.writeFile('a/b/c.md', enc('c'));
    expect(await code(fs.mkdir('a/b/c.md'))).toBe('ALREADY_EXISTS');
    expect(await code(fs.remove('a'))).toBe('CONFLICT');
    await fs.remove('a', { recursive: true });
    expect(await fs.stat('a')).toBeNull();
    expect(await code(fs.remove('a'))).toBe('NOT_FOUND');
    expect(await code(fs.remove(''))).toBe('INVALID_ARGUMENT');
  });

  it('is case-sensitive: trueCase finds only the exact name', async () => {
    const { fs } = setup();
    await fs.writeFile('Read.md', enc('x'));
    expect(fs.caps.caseSensitive).toBe(true);
    expect(await fs.trueCase('Read.md')).toBe('Read.md');
    expect(await fs.trueCase('read.md')).toBeNull();
  });
});

describe('toFsError', () => {
  it('maps the browser storage errors to the PAL codes', () => {
    const e = (name: string) => Object.assign(new Error(name), { name });
    expect(toFsError(e('NotFoundError'), 'a', 'read').code).toBe('NOT_FOUND');
    expect(toFsError(e('NoModificationAllowedError'), 'a', 'write').code).toBe('LOCKED');
    expect(toFsError(e('QuotaExceededError'), 'a', 'write')).toMatchObject({ code: 'IO_ERROR', details: { reason: 'quota' } });
    expect(toFsError(e('TypeError'), 'a\\b', 'write').code).toBe('INVALID_PATH');
    expect(toFsError(e('SomethingElse'), 'a', 'write')).toMatchObject({ code: 'IO_ERROR', retryable: true });
  });
});
