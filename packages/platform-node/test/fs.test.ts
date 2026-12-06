import fspDefault, * as fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as nodePath from 'node:path';
import { decode, encode } from '@gitedit/text';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeFileSystem, isAtomicTempName, LONG_PATH_THRESHOLD, probeLocalVolume, toWorkspaceRelPath, type NodeFileSystem } from '../src/index';
import { dec, enc, isWindows, linkDir, tempDir, tryLinkFile } from './helpers';

let dir: string;
let cleanup: () => Promise<void>;
let fs: NodeFileSystem;

beforeEach(async () => {
  ({ dir, cleanup } = await tempDir());
  await fsp.mkdir(nodePath.join(dir, 'ws'));
  fs = await createNodeFileSystem({ root: nodePath.join(dir, 'ws') });
});

afterEach(async () => {
  await cleanup();
});

const ws = (...p: string[]) => nodePath.join(dir, 'ws', ...p);
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: { code?: string }) => e.code,
  );

describe('open', () => {
  it('fails NOT_FOUND for a missing root and INVALID_ARGUMENT for a file', async () => {
    await expect(createNodeFileSystem({ root: nodePath.join(dir, 'nope') })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await fsp.writeFile(nodePath.join(dir, 'file'), 'x');
    await expect(createNodeFileSystem({ root: nodePath.join(dir, 'file') })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('probes the volume capabilities (NFR-10)', async () => {
    const probed = await createNodeFileSystem({ root: ws(), probe: true, trash: async () => {} });
    expect(probed.caps.trash).toBe(true);
    expect(fs.caps.trash).toBe(false);
    const expected = isWindows
      ? { caseSensitive: false, unicodeNormalizing: false, execBit: false }
      : process.platform === 'linux'
        ? { caseSensitive: true, execBit: true }
        : {};
    expect(probed.caps).toMatchObject(expected);
    expect(typeof probed.caps.caseSensitive).toBe('boolean');
    // Whether the root is on a local volume (D-36: only then may the workspace trust the stat of its own last write);
    // the temp folder usually is, but not in every container (9p, virtiofs).
    expect(probed.caps.localVolume).toBe(await probeLocalVolume(probed.realRoot));
    // An answer, local or not (Linux: the statfs type; macOS: real `df -P` and `mount` output understood).
    expect(probed.caps.localVolume).toBeTypeOf('boolean');
    expect(fs.caps.localVolume).toBeUndefined();
    // The probe cleans up after itself.
    expect(await fsp.readdir(ws())).toEqual([]);
  });

  it('probes inside .git when the root has one', async () => {
    await fsp.mkdir(ws('.git'));
    const probed = await createNodeFileSystem({ root: ws(), probe: true });
    expect(probed.caps.caseSensitive).not.toBe('unknown');
    expect(await fsp.readdir(ws('.git'))).toEqual([]);
    expect(await fsp.readdir(ws())).toEqual(['.git']);
  });
});

describe('read and write (byte-exact, atomic)', () => {
  it('round-trips arbitrary bytes and returns a stat', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62, 0x0d, 0x63, 0x0a, 0xff, 0x00, 0xc3]);
    const st = await fs.writeFile('a.md', bytes);
    expect(st).toMatchObject({ path: 'a.md', kind: 'file', size: bytes.length });
    expect(Number.isInteger(st.mtimeMs)).toBe(true);
    const back = await fs.readFile('a.md');
    expect(back).toEqual(bytes);
    // The result owns its buffer (transferable over RPC).
    expect(back.byteOffset).toBe(0);
    expect(back.buffer.byteLength).toBe(back.byteLength);
    expect(await fs.stat('a.md')).toEqual(st);
  });

  it('keeps CRLF and BOM through the @gitedit/text codec (FR-EDIT-02, NFR-10)', async () => {
    const mixed = enc('\uFEFF# Title\r\n\r\nLine one\r\nLine two\nmixed\r\n');
    await fs.writeFile('mixed.md', mixed);
    const m = decode(await fs.readFile('mixed.md'));
    expect(m.text.includes('\r')).toBe(false);
    await fs.writeFile('mixed.md', encode(m.text, m.encoding));
    expect(await fs.readFile('mixed.md')).toEqual(mixed);

    await fs.writeFile('crlf.md', enc('\uFEFF# Title\r\n\r\nLine one\r\nLine two\r\n'));
    const d = decode(await fs.readFile('crlf.md'));
    await fs.writeFile('crlf.md', encode(d.text.replace('Line one', 'Line 1'), d.encoding));
    expect(dec(await fs.readFile('crlf.md'))).toBe('\uFEFF# Title\r\n\r\nLine 1\r\nLine two\r\n');
  });

  it('writes large files', async () => {
    const big = new Uint8Array(5 * 1024 * 1024).map((_, i) => i % 251);
    await fs.writeFile('big.bin', big);
    expect(Buffer.from(await fs.readFile('big.bin')).equals(Buffer.from(big))).toBe(true);
  });

  it('ifMtime: optimistic concurrency, null = must not exist', async () => {
    const st = await fs.writeFile('n.md', enc('one'), { ifMtime: null });
    await expect(fs.writeFile('n.md', enc('again'), { ifMtime: null })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(fs.writeFile('n.md', enc('stale'), { ifMtime: st.mtimeMs - 5000 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(fs.writeFile('missing.md', enc('x'), { ifMtime: 123 })).rejects.toMatchObject({ code: 'CONFLICT' });
    const st2 = await fs.writeFile('n.md', enc('two'), { ifMtime: st.mtimeMs });
    expect(dec(await fs.readFile('n.md'))).toBe('two');
    // An external change moves the mtime: the next save conflicts.
    const later = new Date(st2.mtimeMs + 10_000);
    await fsp.utimes(ws('n.md'), later, later);
    await expect(fs.writeFile('n.md', enc('three'), { ifMtime: st2.mtimeMs })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(dec(await fs.readFile('n.md'))).toBe('two');
  });

  it('mkdirp creates parents; without it a missing folder is NOT_FOUND', async () => {
    await expect(fs.writeFile('x/y/z.md', enc('z'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await fs.writeFile('x/y/z.md', enc('z'), { mkdirp: true });
    expect(dec(await fs.readFile('x/y/z.md'))).toBe('z');
    await expect(fs.writeFile('x', enc('z'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('leaves no temp files behind and hides them from listings', async () => {
    for (let i = 0; i < 5; i++) await fs.writeFile('t.md', enc(`v${i}`));
    expect((await fsp.readdir(ws())).filter(isAtomicTempName)).toEqual([]);
    await fsp.writeFile(ws('.~gitedit-abcdef012345.tmp'), 'stray');
    expect((await fs.readDir('')).map((e) => e.name)).toEqual(['t.md']);
  });

  it('concurrent atomic writes: readers only ever see complete versions (NFR-05)', async () => {
    const versions = Array.from({ length: 40 }, (_, i) => `version ${i} `.repeat(2000 + i));
    await fs.writeFile('c.md', enc('initial'));
    const valid = new Set(['initial', ...versions]);
    const seen: string[] = [];
    const readErrors: string[] = [];
    const state = { stop: false };
    const reader = (async () => {
      while (!state.stop) {
        try {
          seen.push(dec(await fs.readFile('c.md')));
        } catch (e) {
          // Windows may refuse a read while a rename replaces the file; never a torn file.
          readErrors.push(String((e as { code?: string }).code));
        }
      }
    })();
    const results = await Promise.allSettled(versions.map((v) => fs.writeFile('c.md', enc(v))));
    state.stop = true;
    await reader;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((t) => !valid.has(t))).toEqual([]);
    expect(readErrors.filter((c) => !/^(IO_ERROR|PERMISSION_DENIED|NOT_FOUND)$/.test(c))).toEqual([]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThan(0);
    // A write that loses against a sharing violation fails as a retryable error; it never tears the file.
    expect(results.flatMap((r) => (r.status === 'rejected' ? [(r.reason as { retryable?: boolean }).retryable] : [])).filter((x) => x !== true)).toEqual([]);
    expect(valid.has(dec(await fs.readFile('c.md')))).toBe(true);
    expect((await fsp.readdir(ws())).filter(isAtomicTempName)).toEqual([]);
  });

  it.runIf(isWindows)('refuses to replace read-only files on Windows', async () => {
    await fs.writeFile('m.sh', enc('#!/bin/sh\n'));
    await fsp.chmod(ws('m.sh'), 0o444);
    await expect(fs.writeFile('m.sh', enc('x'))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await fsp.chmod(ws('m.sh'), 0o666);
    expect(dec(await fs.readFile('m.sh'))).toBe('#!/bin/sh\n');
  });

  it.skipIf(isWindows)('keeps the file mode on POSIX (exec bit)', async () => {
    await fs.writeFile('m.sh', enc('#!/bin/sh\n'));
    await fsp.chmod(ws('m.sh'), 0o755);
    await fs.writeFile('m.sh', enc('#!/bin/sh\necho hi\n'));
    expect((await fsp.stat(ws('m.sh'))).mode & 0o777).toBe(0o755);
  });

  it('readMany: batch reads with maxBytes, missing files omitted', async () => {
    await fs.writeFile('a.md', enc('alpha alpha'));
    await fs.writeFile('b.md', enc('beta'));
    await fs.mkdir('dir');
    const all = await fs.readMany(['a.md', 'missing.md', 'b.md', 'dir', '../escape.md']);
    expect([...all.keys()]).toEqual(['a.md', 'b.md']);
    const heads = await fs.readMany(['a.md', 'b.md'], { maxBytes: 5 });
    expect(dec(heads.get('a.md')!)).toBe('alpha');
    expect(dec(heads.get('b.md')!)).toBe('beta');
    const ac = new AbortController();
    ac.abort();
    await expect(fs.readMany(['a.md'], { signal: ac.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('stat/statMany report files, folders and missing paths', async () => {
    await fs.writeFile('f.md', enc('12345'));
    await fs.mkdir('d');
    const [f, d, m] = await fs.statMany(['f.md', 'd', 'nope']);
    expect(f).toMatchObject({ kind: 'file', size: 5, path: 'f.md' });
    expect(d).toMatchObject({ kind: 'dir', path: 'd' });
    expect(m).toBeNull();
    expect(await fs.stat('')).toMatchObject({ kind: 'dir', path: '' });
    expect(await fs.stat('f.md/x')).toBeNull();
  });
});

describe('slow disks (slow-disk audit, D-36)', () => {
  /** Holds every `FileHandle.sync()` (the temp file's `fsync`) until `release()`; `started` resolves at the first one. */
  const holdFsync = async () => {
    const h = await fsp.open(ws(), 'r');
    const proto = Object.getPrototypeOf(h) as { sync(this: unknown): Promise<void> };
    await h.close();
    const sync = proto.sync;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const first = new Promise<void>((r) => (started = r));
    proto.sync = async function (this: unknown) {
      started();
      await gate;
      return sync.call(this);
    };
    return { started: first, release, restore: () => void (proto.sync = sync) };
  };

  it('an outside write that lands during a slow fsync fails the checked write as CONFLICT and is kept (regression)', async () => {
    const st = await fs.writeFile('a.md', enc('original\n'));
    const held = await holdFsync();
    try {
      const write = fs.writeFile('a.md', enc('ours\n'), { ifMtime: st.mtimeMs });
      await held.started;
      // Another program (an AI agent) writes the page while our temp file is still being synced.
      await fsp.writeFile(ws('a.md'), 'theirs (an agent edit)\n');
      held.release();
      await expect(write).rejects.toMatchObject({ code: 'CONFLICT', details: { path: 'a.md', reason: 'changed-while-writing' } });
    } finally {
      held.restore();
    }
    expect(dec(await fs.readFile('a.md'))).toBe('theirs (an agent edit)\n');
    expect((await fsp.readdir(ws())).filter(isAtomicTempName)).toEqual([]);
  });

  it('a file another program creates during the fsync of a new file is kept (ifMtime: null)', async () => {
    const held = await holdFsync();
    try {
      const write = fs.writeFile('new.md', enc('ours\n'), { ifMtime: null });
      await held.started;
      await fsp.writeFile(ws('new.md'), 'theirs\n');
      held.release();
      await expect(write).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      held.restore();
    }
    expect(dec(await fs.readFile('new.md'))).toBe('theirs\n');
  });

  it('an unchecked write (no ifMtime) still replaces the file; a checked one without outside changes goes through', async () => {
    const st = await fs.writeFile('a.md', enc('one'));
    const held = await holdFsync();
    try {
      const checked = fs.writeFile('a.md', enc('two'), { ifMtime: st.mtimeMs });
      await held.started;
      held.release();
      await checked;
      const unchecked = fs.writeFile('a.md', enc('three'));
      await fsp.writeFile(ws('a.md'), 'outside');
      await unchecked;
    } finally {
      held.restore();
    }
    expect(dec(await fs.readFile('a.md'))).toBe('three');
  });

  it('writing an existing file makes no folder calls (the path an editor writes every 0.5-2 s)', async () => {
    await fs.writeFile('docs/page.md', enc('one'), { mkdirp: true });
    const mkdir = fspDefault.mkdir;
    let calls = 0;
    fspDefault.mkdir = ((...args: Parameters<typeof mkdir>) => {
      calls++;
      return mkdir(...args);
    }) as typeof mkdir;
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 5; i++) await fs.writeFile('docs/page.md', enc(`v${i}`), { mkdirp: true });
      expect(calls).toBe(0);
      // A new file in a new folder still creates it.
      await fs.writeFile('docs/new/page.md', enc('new'), { mkdirp: true });
      expect(calls).toBe(1);
    } finally {
      fspDefault.mkdir = mkdir;
      syncBuiltinESMExports();
    }
    expect(dec(await fs.readFile('docs/page.md'))).toBe('v4');
  });

  it('writeDelayMs (the e2e slow-disk hook): a write lands only at the end; renames, deletes and new folders wait first', async () => {
    const DELAY = 250;
    const slow = await createNodeFileSystem({ root: ws(), writeDelayMs: DELAY });
    await fs.writeFile('s.md', enc('old'));
    let t = Date.now();
    const write = slow.writeFile('s.md', enc('new'));
    await new Promise((r) => setTimeout(r, DELAY / 2));
    expect(dec(await fs.readFile('s.md'))).toBe('old');
    await write;
    expect(Date.now() - t).toBeGreaterThanOrEqual(DELAY - 20);
    expect(dec(await fs.readFile('s.md'))).toBe('new');
    for (const op of [() => slow.rename('s.md', 't.md'), () => slow.mkdir('d'), () => slow.remove('t.md')]) {
      t = Date.now();
      await op();
      expect(Date.now() - t).toBeGreaterThanOrEqual(DELAY - 20);
    }
    expect((await fs.readDir('')).map((e) => e.name)).toEqual(['d']);
  });
});

describe('paths and containment', () => {
  it('rejects escapes, absolute and non-canonical paths', async () => {
    expect(await code(fs.readFile('../x'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.readFile('a/../../x'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.stat('/etc/passwd'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.stat('C:/Windows'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.writeFile('a//b.md', enc('x')))).toBe('INVALID_PATH');
    expect(await code(fs.writeFile('./a.md', enc('x')))).toBe('INVALID_PATH');
    expect(await code(fs.writeFile('a/', enc('x')))).toBe('INVALID_PATH');
    expect(await code(fs.writeFile('a\0b', enc('x')))).toBe('INVALID_PATH');
    expect(await fsp.readdir(nodePath.dirname(ws()))).toEqual(['ws']);
  });

  it.runIf(isWindows)('rejects names Windows cannot store (backslash, devices, streams, trailing dots)', async () => {
    expect(await code(fs.writeFile('a\\b.md', enc('x')))).toBe('INVALID_PATH');
    expect(await code(fs.writeFile('con.md', enc('x')))).toBe('INVALID_PATH');
    expect(await code(fs.writeFile('docs/a:stream', enc('x')))).toBe('INVALID_PATH');
    expect(await code(fs.writeFile('a:stream', enc('x')))).toBe('OUTSIDE_WORKSPACE'); // drive-relative
    expect(await code(fs.writeFile('trailing.', enc('x')))).toBe('INVALID_PATH');
    expect(await fsp.readdir(ws())).toEqual([]);
  });

  it('refuses symlinks and junctions that lead outside the workspace', async () => {
    await fsp.mkdir(nodePath.join(dir, 'outside'));
    await fsp.writeFile(nodePath.join(dir, 'outside', 'secret.txt'), 'secret');
    await linkDir(nodePath.join(dir, 'outside'), ws('out'));
    expect(await code(fs.readFile('out/secret.txt'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.readDir('out'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.writeFile('out/new.txt', enc('x')))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.stat('out/secret.txt'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.mkdir('out/sub'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.remove('out/secret.txt'))).toBe('OUTSIDE_WORKSPACE');
    expect((await fs.readMany(['out/secret.txt'])).size).toBe(0);
    // The link itself can be inspected and removed; the target stays.
    expect((await fs.stat('out'))?.kind).toBe('symlink');
    const walked: string[] = [];
    for await (const p of fs.walk('')) walked.push(p);
    expect(walked).toEqual([]);
    await fs.remove('out');
    expect(await fsp.readFile(nodePath.join(dir, 'outside', 'secret.txt'), 'utf8')).toBe('secret');
    expect(await fsp.readdir(nodePath.join(dir, 'outside'))).toEqual(['secret.txt']);
  });

  it('refuses links and junctions that lead into a git directory of the workspace', async () => {
    // Regression: a junction in the docs reached .git/hooks, so a page write could plant a hook that git runs.
    await fsp.mkdir(ws('.git', 'hooks'), { recursive: true });
    await fsp.writeFile(ws('.git', 'config'), '[core]\n');
    await linkDir(ws('.git', 'hooks'), ws('docs-hooks'));
    await linkDir(ws('.git'), ws('meta'));
    expect(await code(fs.writeFile('docs-hooks/pre-commit', enc('#!/bin/sh\nevil\n')))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.readFile('meta/config'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.readDir('meta'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.mkdir('docs-hooks/sub'))).toBe('OUTSIDE_WORKSPACE');
    await expect(fs.writeFile('docs-hooks/x', enc('x'))).rejects.toThrow(/git directory/);
    expect(await fsp.readdir(ws('.git', 'hooks'))).toEqual([]);
    // Only `.git` itself: folders whose names merely end in "git" stay usable.
    await fs.writeFile('agit/page.md', enc('x'), { mkdirp: true });
    expect(dec(await fs.readFile('agit/page.md'))).toBe('x');
  });

  it('follows links that stay inside the workspace', async () => {
    await fs.writeFile('real/page.md', enc('inside'), { mkdirp: true });
    await linkDir(ws('real'), ws('alias'));
    expect(dec(await fs.readFile('alias/page.md'))).toBe('inside');
    expect((await fs.readDir('alias')).map((e) => e.name)).toEqual(['page.md']);
  });

  it('writes through a file symlink inside the workspace and keeps the link', async ({ skip }) => {
    await fs.writeFile('real/page.md', enc('inside'), { mkdirp: true });
    // Windows needs Developer Mode or admin rights for file symlinks.
    if (!(await tryLinkFile(ws('real', 'page.md'), ws('page-link.md')))) skip();
    const st = await fs.stat('page-link.md');
    expect(st).toMatchObject({ kind: 'symlink', size: 6 });
    await fs.writeFile('page-link.md', enc('changed'), { ifMtime: st!.mtimeMs });
    expect(dec(await fs.readFile('real/page.md'))).toBe('changed');
    expect((await fsp.lstat(ws('page-link.md'))).isSymbolicLink()).toBe(true);
  });

  it('toWorkspaceRelPath converts host paths and refuses outside ones', () => {
    expect(toWorkspaceRelPath(ws(), ws('docs', 'a.md'))).toBe('docs/a.md');
    expect(toWorkspaceRelPath(ws(), ws())).toBe('');
    expect(toWorkspaceRelPath(ws(), ws('docs', 'Cafe\u0301.md'))).toBe('docs/Caf\u00e9.md');
    expect(() => toWorkspaceRelPath(ws(), nodePath.join(dir, 'other'))).toThrowError(expect.objectContaining({ code: 'OUTSIDE_WORKSPACE' }));
    expect(() => toWorkspaceRelPath(ws(), nodePath.join(dir, 'ws-sibling', 'a.md'))).toThrowError(expect.objectContaining({ code: 'OUTSIDE_WORKSPACE' }));
  });

  it.runIf(isWindows)('toWorkspaceRelPath compares host paths case-insensitively on Windows', () => {
    expect(toWorkspaceRelPath(ws(), ws('DOCS', 'A.md').toUpperCase())).toBe('DOCS/A.MD');
  });

  it('absolutePath maps RelPaths to host paths', () => {
    expect(fs.absolutePath('docs/a.md')).toBe(ws('docs', 'a.md'));
    expect(() => fs.absolutePath('../a')).toThrowError(expect.objectContaining({ code: 'OUTSIDE_WORKSPACE' }));
  });
});

describe('long paths (Windows \\\\?\\)', () => {
  it('reads, writes, lists, renames and deletes beyond MAX_PATH', async () => {
    const segs = Array.from({ length: 12 }, (_, i) => `segment-${i}-abcdefghijklmnopqrstuvwxyz`);
    const deep = `${segs.join('/')}/page.md`;
    expect(ws(...deep.split('/')).length).toBeGreaterThan(Math.max(300, LONG_PATH_THRESHOLD));
    await fs.writeFile(deep, enc('deep'), { mkdirp: true });
    expect(dec(await fs.readFile(deep))).toBe('deep');
    expect(await fs.stat(deep)).toMatchObject({ kind: 'file', size: 4 });
    expect((await fs.readDir(segs.join('/'))).map((e) => e.name)).toEqual(['page.md']);
    const walked: string[] = [];
    for await (const p of fs.walk('')) walked.push(p);
    expect(walked).toEqual([deep]);
    const moved = `${segs.join('/')}/moved.md`;
    await fs.rename(deep, moved);
    expect(dec(await fs.readFile(moved))).toBe('deep');
    expect((await fs.readMany([moved])).size).toBe(1);
    expect(await fs.trueCase(moved.toUpperCase())).toBe(isWindows ? moved : null);
    await fs.remove(segs[0]!, { recursive: true });
    expect(await fs.stat(segs[0]!)).toBeNull();
  });
});

describe('folders, walk and listings', () => {
  it('readDir sorts by code unit order and reports kinds', async () => {
    await fs.writeFile('b.md', enc(''));
    await fs.writeFile('B.md', enc('')).catch(() => {}); // same file on case-insensitive volumes
    await fs.writeFile('a.md', enc(''));
    await fs.mkdir('Zeta');
    const names = (await fs.readDir('')).map((e) => `${e.name}:${e.kind}`);
    const want = ['Zeta:dir', 'a.md:file', 'b.md:file'];
    // Case-sensitive volumes also list "B.md" (before "Zeta" in code unit order).
    expect(isWindows ? names : names.filter((n) => want.includes(n))).toEqual(want);
    expect(await code(fs.readDir('a.md'))).toBe('INVALID_ARGUMENT');
    expect(await code(fs.readDir('missing'))).toBe('NOT_FOUND');
  });

  it('walk is depth-first and sorted, honours ignore, includeDirs and the abort signal', async () => {
    for (const p of ['docs/b.md', 'docs/a/z.md', 'docs/a/y.md', 'node_modules/x/i.js', 'README.md', 'docs/c.png'])
      await fs.writeFile(p, enc(p), { mkdirp: true });
    const seen: string[] = [];
    for await (const p of fs.walk('', { ignore: (q, kind) => (kind === 'dir' && q.endsWith('node_modules')) || q.endsWith('.png') })) seen.push(p);
    expect(seen).toEqual(['README.md', 'docs/a/y.md', 'docs/a/z.md', 'docs/b.md']);
    const withDirs: string[] = [];
    for await (const p of fs.walk('docs', { includeDirs: true })) withDirs.push(p);
    expect(withDirs).toEqual(['docs/a', 'docs/a/y.md', 'docs/a/z.md', 'docs/b.md', 'docs/c.png']);
    const ac = new AbortController();
    const iter = fs.walk('', { signal: ac.signal })[Symbol.asyncIterator]();
    expect((await iter.next()).value).toBe('README.md');
    ac.abort();
    await expect(iter.next()).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(
      (async () => {
        for await (const _ of fs.walk('missing')) void _;
      })(),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('mkdir: recursive and not', async () => {
    await expect(fs.mkdir('p/q')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await fs.mkdir('p/q', { recursive: true });
    await fs.mkdir('p/q', { recursive: true });
    await expect(fs.mkdir('p')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect((await fs.stat('p/q'))?.kind).toBe('dir');
  });
});

describe('rename', () => {
  it('moves files and folders, creating the target parent', async () => {
    await fs.writeFile('a.md', enc('a'));
    await fs.rename('a.md', 'deep/er/b.md');
    expect(dec(await fs.readFile('deep/er/b.md'))).toBe('a');
    expect(await fs.stat('a.md')).toBeNull();
    await fs.rename('deep', 'moved');
    expect(dec(await fs.readFile('moved/er/b.md'))).toBe('a');
  });

  it('refuses to overwrite unless asked; never mixes files and folders', async () => {
    await fs.writeFile('a.md', enc('a'));
    await fs.writeFile('b.md', enc('b'));
    await expect(fs.rename('a.md', 'b.md')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await fs.rename('a.md', 'b.md', { overwrite: true });
    expect(dec(await fs.readFile('b.md'))).toBe('a');
    await fs.mkdir('dir');
    await expect(fs.rename('b.md', 'dir', { overwrite: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(fs.rename('dir', 'dir/sub')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(fs.rename('nope.md', 'x.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await fs.writeFile('full/x.md', enc('x'), { mkdirp: true });
    await expect(fs.rename('dir', 'full', { overwrite: true })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await fs.mkdir('empty');
    await fs.rename('dir', 'empty', { overwrite: true });
    expect(await fs.stat('dir')).toBeNull();
  });

  it('case-only renames of files and folders (via a temporary name)', async () => {
    await fs.writeFile('Guides/Deploy.md', enc('d'), { mkdirp: true });
    await fs.rename('Guides/Deploy.md', 'Guides/deploy.md');
    expect((await fs.readDir('Guides')).map((e) => e.name)).toEqual(['deploy.md']);
    await fs.rename('Guides', 'guides');
    expect((await fs.readDir('')).map((e) => e.name)).toEqual(['guides']);
    expect(dec(await fs.readFile('guides/deploy.md'))).toBe('d');
    expect(await fs.trueCase('GUIDES/DEPLOY.md')).toBe(fs.caps.caseSensitive === true ? null : 'guides/deploy.md');
    expect((await fsp.readdir(ws())).filter(isAtomicTempName)).toEqual([]);
  });
});

describe('remove and trash', () => {
  it('removes files and folders with the expected errors', async () => {
    await fs.writeFile('d/a.md', enc('a'), { mkdirp: true });
    await expect(fs.remove('d')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await fs.remove('d/a.md');
    await fs.remove('d');
    await expect(fs.remove('d')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await fs.writeFile('e/f/g.md', enc('g'), { mkdirp: true });
    await fs.remove('e', { recursive: true });
    expect(await fs.stat('e')).toBeNull();
    await expect(fs.remove('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('toTrash goes through the injected port (the utilityProcess has no shell.trashItem)', async () => {
    await fs.writeFile('t.md', enc('t'));
    await expect(fs.remove('t.md', { toTrash: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const trashed: string[] = [];
    const withTrash = await createNodeFileSystem({
      root: ws(),
      trash: async (abs) => {
        trashed.push(abs);
        await fsp.rm(abs);
      },
    });
    expect(withTrash.caps.trash).toBe(true);
    await withTrash.remove('t.md', { toTrash: true });
    expect(trashed).toHaveLength(1);
    expect(nodePath.basename(trashed[0]!)).toBe('t.md');
    expect(await withTrash.stat('t.md')).toBeNull();
    await withTrash.writeFile('u.md', enc('u'));
    const failing = await createNodeFileSystem({ root: ws(), trash: async () => Promise.reject(new Error('no trash')) });
    await expect(failing.remove('u.md', { toTrash: true })).rejects.toMatchObject({ code: 'IO_ERROR' });
  });
});

describe('Unicode normalization (NFR-10)', () => {
  it('finds NFD names on disk under their NFC RelPath', async () => {
    const nfd = 'Cafe\u0301';
    const nfc = 'Caf\u00e9';
    await fsp.mkdir(ws(nfd));
    await fsp.writeFile(ws(nfd, `${nfd}.md`), 'cafe');
    expect((await fs.readDir('')).map((e) => e.name)).toEqual([nfc]);
    expect(dec(await fs.readFile(`${nfc}/${nfc}.md`))).toBe('cafe');
    expect(await fs.stat(`${nfc}/${nfc}.md`)).toMatchObject({ kind: 'file', size: 4 });
    expect(await fs.trueCase(`${nfc}/${nfc}.md`)).toBe(`${nfc}/${nfc}.md`);
    const walked: string[] = [];
    for await (const p of fs.walk('')) walked.push(p);
    expect(walked).toEqual([`${nfc}/${nfc}.md`]);
    await fs.writeFile(`${nfc}/${nfc}.md`, enc('changed'));
    expect(await fsp.readFile(ws(nfd, `${nfd}.md`), 'utf8')).toBe('changed');
    expect((await fsp.readdir(ws(nfd))).length).toBe(1);
  });

  // Regression (NFR-07): below a folder found by its NFD name, the path was used without resolving it again, so a link
  // or junction there led outside the workspace (a cloned repository can bring such a layout on Linux).
  it('keeps links below an NFD folder inside the workspace', async () => {
    const nfd = 'Cafe\u0301';
    const nfc = 'Caf\u00e9';
    await fsp.mkdir(nodePath.join(dir, 'outside'));
    await fsp.writeFile(nodePath.join(dir, 'outside', 'secret.txt'), 'secret');
    await fsp.mkdir(ws(nfd));
    await linkDir(nodePath.join(dir, 'outside'), ws(nfd, 'out'));
    expect(await code(fs.readFile(`${nfc}/out/secret.txt`))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.readDir(`${nfc}/out`))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.writeFile(`${nfc}/out/new.txt`, enc('x')))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.writeFile(`${nfc}/out/sub/new.txt`, enc('x'), { mkdirp: true }))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.stat(`${nfc}/out/secret.txt`))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.mkdir(`${nfc}/out/sub`))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.remove(`${nfc}/out/secret.txt`))).toBe('OUTSIDE_WORKSPACE');
    expect((await fs.readMany([`${nfc}/out/secret.txt`])).size).toBe(0);
    expect(await fsp.readdir(nodePath.join(dir, 'outside'))).toEqual(['secret.txt']);
    // Links that stay inside are still followed.
    await fs.writeFile('real/page.md', enc('inside'), { mkdirp: true });
    await linkDir(ws('real'), ws(nfd, 'alias'));
    expect(dec(await fs.readFile(`${nfc}/alias/page.md`))).toBe('inside');
    expect((await fs.readDir(`${nfc}/alias`)).map((e) => e.name)).toEqual(['page.md']);
  });

  it('keeps a file link in an NFD folder inside the workspace', async ({ skip }) => {
    await fsp.mkdir(nodePath.join(dir, 'outside'));
    await fsp.writeFile(nodePath.join(dir, 'outside', 'secret.txt'), 'secret');
    await fsp.mkdir(ws('Cafe\u0301'));
    // Windows needs Developer Mode or admin rights for file symlinks.
    if (!(await tryLinkFile(nodePath.join(dir, 'outside', 'secret.txt'), ws('Cafe\u0301', 'leak.txt')))) skip();
    expect(await code(fs.readFile('Caf\u00e9/leak.txt'))).toBe('OUTSIDE_WORKSPACE');
    expect(await code(fs.writeFile('Caf\u00e9/leak.txt', enc('x')))).toBe('OUTSIDE_WORKSPACE');
    expect(await fsp.readFile(nodePath.join(dir, 'outside', 'secret.txt'), 'utf8')).toBe('secret');
  });

  // Regression: when both spellings of a folder were links to nothing, the lookup went back and forth between them for
  // ever. macOS volumes keep only one of two names that differ in normalization.
  it.skipIf(process.platform === 'darwin')(
    'finds nothing, and returns, when both spellings of a folder are links to nothing',
    async () => {
      await linkDir(nodePath.join(dir, 'gone-1'), ws('Cafe\u0301'));
      await linkDir(nodePath.join(dir, 'gone-2'), ws('Caf\u00e9'));
      expect(await code(fs.readFile('Caf\u00e9/page.md'))).toBe('NOT_FOUND');
      expect(await code(fs.writeFile('Caf\u00e9/page.md', enc('x')))).toBe('NOT_FOUND');
    },
    3000,
  );
});

describe.skipIf(!isWindows)('Windows sharing violations (antivirus, editors)', () => {
  /**
   * Opens `file` without sharing in another process (like a scanner or Word would) and holds it for `ms`, or with
   * `ms: null` until `release()`. `released` resolves with the time the process exited.
   */
  const lock = async (file: string, ms: number | null) => {
    const { spawn } = await import('node:child_process');
    // Retry the open: a virus scanner may still be looking at the freshly written file.
    const script = [
      `$f = $null; $n = 0`,
      `while ($f -eq $null -and $n -lt 250) { try { $f = [System.IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'ReadWrite', 'None') } catch { $n++; Start-Sleep -Milliseconds 20 } }`,
      `if ($f -eq $null) { exit 1 }`,
      `[Console]::Out.WriteLine('locked'); [Console]::Out.Flush()`,
      ms === null ? `[void][Console]::In.ReadLine(); $f.Close()` : `Start-Sleep -Milliseconds ${ms}; $f.Close()`,
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d: Buffer) => d.toString().includes('locked') && resolve());
      child.once('exit', () => reject(new Error('powershell exited before locking')));
    });
    // Wrapped: an async function returning a bare promise would adopt it, and awaiting lock() would wait for the release.
    return {
      released: new Promise<number>((resolve) => child.on('exit', () => resolve(Date.now()))),
      release: () => child.stdin.end('\n'),
    };
  };

  it('retries a folder move while a file inside is briefly locked, then succeeds', async () => {
    await fs.writeFile('dir/locked.md', enc('before'), { mkdirp: true });
    const held = await lock(ws('dir', 'locked.md'), null);
    // Released 100 ms into the move's retries (the backoff lasts about 1 s) by a signal, not after a fixed time from
    // taking the lock: on a busy Windows runner the 250 ms lock was not over within the retries. If the move still
    // fails, the error says how long after the release it gave up (another process, such as a scanner, holding on).
    const moving = fs.rename('dir', 'moved').then(
      () => null,
      (e: unknown) => e,
    );
    await new Promise((r) => setTimeout(r, 100));
    held.release();
    const releasedAt = await held.released;
    const failed = await moving;
    if (failed) throw new Error(`The move gave up ${Date.now() - releasedAt} ms after the lock was released.`, { cause: failed });
    expect(dec(await fs.readFile('moved/locked.md'))).toBe('before');
  }, 20_000);

  it('gives up after about a second with a retryable IO_ERROR; a save never tears the file', async () => {
    await fs.writeFile('d/held.md', enc('original'), { mkdirp: true });
    const { released } = await lock(ws('d', 'held.md'), 4000);
    const t = Date.now();
    await expect(fs.rename('d', 'e')).rejects.toMatchObject({ code: 'IO_ERROR', retryable: true });
    expect(Date.now() - t).toBeGreaterThanOrEqual(900);
    await expect(fs.readFile('d/held.md')).rejects.toMatchObject({ code: 'IO_ERROR', retryable: true });
    const saved = await fs.writeFile('d/held.md', enc('new')).then(
      () => 'saved',
      (e: { code: string; retryable: boolean }) => `${e.code}:${e.retryable}`,
    );
    // With POSIX rename semantics (Windows 10 1809+ NTFS) replacing even a file opened without sharing works; on other
    // volumes it fails as a retryable IO_ERROR after the same backoff. Either way the file is never torn.
    expect(['saved', 'IO_ERROR:true']).toContain(saved);
    await released;
    expect(dec(await fs.readFile('d/held.md'))).toBe(saved === 'saved' ? 'new' : 'original');
    expect((await fsp.readdir(ws('d'))).filter(isAtomicTempName)).toEqual([]);
  }, 20_000);
});
