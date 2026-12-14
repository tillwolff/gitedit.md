import { describe, expect, it } from 'vitest';
import { GitEditError, type FileSystem } from '@gitedit/platform';
import { checkOpfsKeepsFiles, createOpfsFileSystem, toFsError } from '../src/opfs';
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

const names = (dir: MemDir) => [...dir.children.keys()].sort();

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

  it('writes only the bytes of a view, not the rest of its buffer (isomorphic-git writes pooled Buffers)', async () => {
    const { fs } = setup();
    const pool = enc('xxPACKyy');
    const view = pool.subarray(2, 6);
    await fs.writeFile('a.pack', view);
    pool.set(enc('ZZZZ'), 2); // the pool is reused after the write
    expect(dec(await fs.readFile('a.pack'))).toBe('PACK');
    expect((await fs.readFile('a.pack')).buffer.byteLength).toBe(4);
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
    await fs.mkdir('a/b', { recursive: true });
    // The desktop's codes (platform-node), so the app sees the same on both.
    expect(await code(fs.mkdir('a/b'))).toBe('ALREADY_EXISTS');
    expect(await code(fs.mkdir(''))).toBe('ALREADY_EXISTS');
    await fs.mkdir('', { recursive: true });
    await fs.writeFile('a/b/c.md', enc('c'));
    expect(await code(fs.mkdir('a/b/c.md'))).toBe('ALREADY_EXISTS');
    expect(await code(fs.remove('a'))).toBe('INVALID_ARGUMENT');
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

  it('walks only folders: a file is INVALID_ARGUMENT, a subfolder that went away is skipped', async () => {
    const { fs, root } = setup();
    await fs.writeFile('a/x.md', enc(''), { mkdirp: true });
    await fs.writeFile('b/y.md', enc(''), { mkdirp: true });
    expect(await code(all(fs.walk('a/x.md')))).toBe('INVALID_ARGUMENT');
    const out: string[] = [];
    for await (const p of fs.walk('')) {
      out.push(p);
      if (p === 'a/x.md') root.children.delete('b');
    }
    expect(out).toEqual(['a/x.md']);
  });

  it('leaves out files it cannot read in readMany, as the desktop does', async () => {
    const { fs, root } = setup();
    await fs.writeFile('a.md', enc('a'));
    await fs.writeFile('b.md', enc('b'));
    const b = root.children.get('b.md') as unknown as { getFile(): Promise<unknown> };
    b.getFile = async () => {
      throw Object.assign(new Error('gone'), { name: 'NotReadableError' });
    };
    expect([...(await fs.readMany(['a.md', 'b.md']))].map(([p]) => p)).toEqual(['a.md']);
  });

  it('writes a new file under a temp name and moves it in place, so it never shows up empty', async () => {
    const { fs, root } = setup();
    const seen: string[][] = [];
    root.opts.hooks = { write: () => void seen.push(names(root)) };
    await fs.writeFile('new.md', enc('hello'));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.some((n) => n === 'new.md')).toBe(false);
    expect(names(root)).toEqual(['new.md']);
    // A failed write leaves nothing behind, temp file included.
    root.opts.hooks = {
      write: () => {
        throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
      },
    };
    expect(await code(fs.writeFile('other.md', enc('x')))).toBe('IO_ERROR');
    expect(names(root)).toEqual(['new.md']);
  });

  it('runs changes one at a time: two writes of one new file with ifMtime null cannot both win', async () => {
    const { fs, root } = setup();
    let release!: () => void;
    const paused = new Promise<void>((r) => (release = r));
    let calls = 0;
    root.opts.hooks = { write: async () => (++calls === 1 ? paused : undefined) };
    const first = fs.writeFile('a.md', enc('first'), { ifMtime: null });
    const second = fs.writeFile('a.md', enc('second'), { ifMtime: null });
    await Promise.resolve();
    release();
    expect([await code(first), await code(second)]).toEqual(['ok', 'CONFLICT']);
    expect(dec(await fs.readFile('a.md'))).toBe('first');
  });

  it('fails a write whose file another tab changed while the bytes were written', async () => {
    const { fs, root } = setup();
    const st = await fs.writeFile('a.md', enc('one'));
    // The other tab writes the file through its own handle, outside this file system's queue.
    root.opts.hooks = {
      write: async () => {
        root.opts.hooks = {};
        const w = await (await root.getFileHandle('a.md')).createWritable();
        await w.write(enc('theirs'));
        await w.close();
      },
    };
    const err = await fs.writeFile('a.md', enc('mine'), { ifMtime: st.mtimeMs }).catch((e: GitEditError) => e);
    expect(err).toMatchObject({ code: 'CONFLICT', details: { reason: 'changed-while-writing' } });
    expect(dec(await fs.readFile('a.md'))).toBe('theirs');
  });

  it('puts the replaced file back when a rename over it fails, and cleans up a folder copy that failed', async () => {
    const { fs, root } = setup();
    await fs.writeFile('a.md', enc('A'));
    await fs.writeFile('b.md', enc('B'));
    root.opts.hooks = {
      move: (name, to) => {
        if (name === 'a.md' && to === 'b.md') throw Object.assign(new Error('busy'), { name: 'NoModificationAllowedError' });
      },
    };
    expect(await code(fs.rename('a.md', 'b.md', { overwrite: true }))).toBe('LOCKED');
    expect(names(root)).toEqual(['a.md', 'b.md']);
    expect(dec(await fs.readFile('b.md'))).toBe('B');

    root.opts.hooks = {};
    await fs.writeFile('docs/one.md', enc('1'), { mkdirp: true });
    await fs.writeFile('docs/two.md', enc('2'));
    let writes = 0;
    root.opts.hooks = {
      write: () => {
        if (++writes === 2) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
      },
    };
    expect(await code(fs.rename('docs', 'guides'))).toBe('IO_ERROR');
    expect(await fs.stat('guides')).toBeNull();
    expect(await all(fs.walk('docs'))).toEqual(['docs/one.md', 'docs/two.md']);
    root.opts.hooks = {};
    await fs.mkdir('empty');
    await fs.writeFile('full/x.md', enc('x'), { mkdirp: true });
    expect(await code(fs.rename('docs', 'full', { overwrite: true }))).toBe('ALREADY_EXISTS');
  });
});

describe('checkOpfsKeepsFiles (F58)', () => {
  it('passes where files are kept, and leaves nothing behind', async () => {
    const root = new MemDir();
    await checkOpfsKeepsFiles(root);
    expect(names(root)).toEqual([]);
  });

  it('says the browser keeps no files when a written file comes back empty (Playwright WebKit on Windows)', async () => {
    const root = new MemDir();
    const real = root.getFileHandle.bind(root);
    // Writes that succeed and keep nothing.
    root.getFileHandle = async (name, o) => {
      const handle = await real(name, o);
      handle.createWritable = async () => ({ write: async () => {}, close: async () => {}, abort: async () => {} });
      return handle;
    };
    const err = await checkOpfsKeepsFiles(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitEditError);
    expect((err as GitEditError).code).toBe('UNSUPPORTED');
    expect((err as GitEditError).details).toEqual({ reason: 'no-storage' });
    expect((err as GitEditError).message).toMatch(/does not keep the files GitEdit\.md saves/);
    expect(names(root)).toEqual([]);
  });

  it('says so, with the browser error, when writing fails', async () => {
    const root = new MemDir('', { move: true, hooks: { write: () => Promise.reject(new DOMException('The operation failed', 'UnknownError')) } });
    const err = (await checkOpfsKeepsFiles(root).catch((e: unknown) => e)) as GitEditError;
    expect(err.code).toBe('UNSUPPORTED');
    expect(err.details).toEqual({ reason: 'no-storage', cause: 'UnknownError' });
    expect(names(root)).toEqual([]);
  });

  it('reports a full storage as full, not as a browser that keeps nothing', async () => {
    const root = new MemDir('', { move: true, hooks: { write: () => Promise.reject(new DOMException('Quota exceeded', 'QuotaExceededError')) } });
    const err = (await checkOpfsKeepsFiles(root).catch((e: unknown) => e)) as GitEditError;
    expect(err.code).toBe('IO_ERROR');
    expect(err.details).toMatchObject({ reason: 'quota' });
    expect(names(root)).toEqual([]);
  });
});
