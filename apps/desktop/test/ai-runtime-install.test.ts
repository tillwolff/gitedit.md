import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, isGitEditError, type ErrorCode } from '@gitedit/platform';
import {
  aboutMegabytes,
  createRuntimeInstaller,
  rememberSignedIn,
  renameFolder,
  RUNTIME_MANIFEST,
  runtimeDownload,
  SIGNED_IN_FLAG,
  wasSignedIn,
  type RuntimeManifest,
} from '../src/host/ai-runtime-install';
import { entrySegments, pathMatcher, readTar, TarError, type TarEntry } from '../src/host/tar';

/**
 * The file streams the installer writes with, holding their open when a test says so (as a busy disk or thread pool
 * does). Everything else of `node:fs` is the real thing.
 */
const fsHooks = vi.hoisted(() => ({
  /** Resolves when the stream for `path` may open its file. */
  beforeOpen: null as ((path: string) => Promise<void>) | null,
  /** The file at `path` was opened. */
  opened: null as ((path: string) => void) | null,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const createWriteStream: typeof fs.createWriteStream = (path, options) => {
    const hold = fsHooks.beforeOpen;
    if (!hold || typeof options !== 'object' || options === null) return fs.createWriteStream(path, options);
    const open: typeof fs.open = ((p: string, flags: string, mode: number, cb: (err: NodeJS.ErrnoException | null, fd: number) => void) =>
      void hold(String(p)).then(() =>
        fs.open(p, flags, mode, (err, fd) => {
          cb(err, fd);
          fsHooks.opened?.(String(p));
        }),
      )) as never;
    return fs.createWriteStream(path, { ...options, fs: { open, write: fs.write, writev: fs.writev, close: fs.close } });
  };
  return { ...fs, default: { ...fs, createWriteStream }, createWriteStream };
});

/**
 * The runtime installer (D-42 "The runtimes are downloaded on first use, not shipped"): gzipped tar fixtures built
 * here (ustar, pax and GNU long names, links, unsafe paths) served by a fake fetch that honours its signal like the
 * real one; the pinned manifest `ai-runtimes.json` is checked against package.json.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  fsHooks.beforeOpen = null;
  fsHooks.opened = null;
  for (const c of cleanups.splice(0).toReversed()) await c();
});

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gair-')));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

// ---------------------------------------------------------------------------------------------------- tar fixtures

interface Item {
  readonly path: string;
  readonly data?: string;
  readonly mode?: number;
  /** `0` file (default), `5` folder, `2` symlink, `1` hardlink. */
  readonly type?: '0' | '5' | '2' | '1';
  readonly link?: string;
  /** How a path longer than 100 bytes is written. */
  readonly long?: 'pax' | 'gnu' | 'prefix';
}

function header(name: string, o: { size: number; mode: number; type: string; link?: string; prefix?: string; gnu?: boolean }): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(`${o.mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(`${o.size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write('14707033400\0', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(o.type, 156, 1, 'ascii');
  if (o.link) h.write(o.link, 157, 100, 'utf8');
  if (o.gnu) h.write('ustar  \0', 257, 8, 'ascii');
  else {
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
  }
  if (o.prefix) h.write(o.prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

function padded(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function paxRecord(key: string, value: string): string {
  for (let len = key.length + value.length + 3; ;) {
    const record = `${len} ${key}=${value}\n`;
    const n = Buffer.byteLength(record);
    if (n === len) return record;
    len = n;
  }
}

function tar(items: readonly Item[]): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    const data = Buffer.from(item.data ?? '');
    const type = item.type ?? '0';
    const mode = item.mode ?? (type === '5' ? 0o755 : 0o644);
    const size = type === '0' ? data.length : 0;
    let name = item.path;
    let prefix: string | undefined;
    if (item.long === 'pax') {
      const records = Buffer.from(paxRecord('path', item.path));
      parts.push(header('PaxHeaders/x', { size: records.length, mode: 0o644, type: 'x' }), padded(records));
      name = item.path.slice(-100);
    } else if (item.long === 'gnu') {
      const long = Buffer.from(`${item.path}\0`);
      parts.push(header('././@LongLink', { size: long.length, mode: 0o644, type: 'L', gnu: true }), padded(long));
      name = item.path.slice(0, 100);
    } else if (item.long === 'prefix') {
      const cut = item.path.lastIndexOf('/', 154);
      prefix = item.path.slice(0, cut);
      name = item.path.slice(cut + 1);
    }
    parts.push(header(name, { size, mode, type, ...(item.link ? { link: item.link } : {}), ...(prefix ? { prefix } : {}), gnu: item.long === 'gnu' }));
    if (size) parts.push(padded(data));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const tgz = (items: readonly Item[]): Buffer => gzipSync(tar(items));
const sri = (bytes: Uint8Array): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/** A small runtime package as npm packs it. */
const PACKAGE: readonly Item[] = [
  { path: 'package/package.json', data: '{"name":"fake-runtime"}' },
  { path: 'package/bin/', type: '5' },
  { path: 'package/bin/run', data: '#!/bin/sh\necho runtime\n', mode: 0o755 },
  { path: 'package/lib/data.txt', data: 'data' },
  { path: 'package/lib/helper', data: 'helper', mode: 0o755 },
  { path: 'package/docs/guide.md', data: 'left out' },
  { path: 'package/vendor/x86/voice/lib/big.dll', data: 'left out too' },
  { path: 'package/vendor/x86/bin/rg', data: 'kept', mode: 0o755 },
];

function manifestFor(
  bytes: Uint8Array,
  o: { version?: string; integrity?: string; size?: number; executable?: string; leaveOut?: string[] } = {},
): RuntimeManifest {
  const build = {
    package: 'fake-runtime@1.0.0',
    tarball: 'https://registry.example/fake-runtime-1.0.0.tgz',
    integrity: o.integrity ?? sri(bytes),
    size: o.size ?? bytes.length,
    unpackedSize: 4096,
    executable: o.executable ?? 'bin/run',
  };
  return {
    copilot: {
      name: 'GitHub Copilot',
      version: o.version ?? '1.0.0',
      leaveOut: o.leaveOut ?? ['docs/**', 'vendor/*/voice/**'],
      platforms: { 'linux-x64': build },
    },
    codex: { name: 'Codex', version: '0.1.0', leaveOut: [], platforms: { 'linux-x64': build } },
  };
}

/**
 * A fake of the host's fetch: serves `bytes` in chunks; `hold` keeps everything after the first chunk (with
 * `holdFirst` every chunk) back until it resolves; an abort errors the body like the real fetch.
 */
function server(bytes: Uint8Array, o: { status?: number; chunk?: number; hold?: Promise<void>; holdFirst?: boolean; fail?: boolean } = {}) {
  const requests: { url: string; signal: AbortSignal | null }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const signal = init.signal ?? null;
    requests.push({ url, signal });
    if (signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError');
    if (o.fail) throw new TypeError('fetch failed');
    if (o.status && o.status !== 200) return new Response('not here', { status: o.status });
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        signal?.addEventListener(
          'abort',
          () => {
            try {
              c.error(new DOMException('This operation was aborted', 'AbortError'));
            } catch {
              // already closed
            }
          },
          { once: true },
        );
      },
      async pull(c) {
        if ((at > 0 || o.holdFirst) && o.hold) await o.hold;
        if (signal?.aborted) return;
        if (at >= bytes.length) return c.close();
        const n = Math.min(o.chunk ?? 1024, bytes.length - at);
        c.enqueue(bytes.slice(at, at + n));
        at += n;
      },
    });
    return new Response(body, { status: 200, headers: { 'content-length': String(bytes.length) } });
  };
  return { fetch, requests };
}

/** Waits for a state (never for a time: under load any delay can be too short). */
async function until(condition: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!condition()) throw new Error('not yet');
    },
    { timeout: 10_000, interval: 2 },
  );
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

async function rejection(p: Promise<unknown>): Promise<GitEditError> {
  try {
    await p;
  } catch (err) {
    if (isGitEditError(err)) return err;
    throw err;
  }
  throw new Error('expected a rejection');
}

/** Rejects with `code`; `message` is the whole message (a string) or a pattern. */
async function expectCode(p: Promise<unknown>, code: ErrorCode, message: string | RegExp = /./): Promise<GitEditError> {
  const err = await rejection(p);
  expect(err.code).toBe(code);
  expect(err.message).toMatch(typeof message === 'string' ? new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : message);
  return err;
}

const names = async (dir: string): Promise<string[]> => (await readdir(dir).catch(() => [] as string[])).sort();
const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );
const execBits = async (p: string): Promise<number> => (await stat(p)).mode & 0o111;

type SetupOptions = Parameters<typeof manifestFor>[1] &
  Parameters<typeof server>[1] & {
    /** Also hears every log line (after it is recorded). */
    onLog?: (message: string) => void;
    statfs?: Parameters<typeof createRuntimeInstaller>[0]['statfs'];
  };

async function setup(items: readonly Item[] = PACKAGE, o: SetupOptions = {}) {
  const root = await tempDir();
  const dir = join(root, 'runtimes');
  const bytes = tgz(items);
  const net = server(bytes, o);
  const logs: string[] = [];
  const installer = createRuntimeInstaller({
    dir,
    fetch: net.fetch,
    platform: 'linux',
    arch: 'x64',
    manifest: manifestFor(bytes, o),
    log: (m) => {
      logs.push(m);
      o.onLog?.(m);
    },
    ...(o.statfs ? { statfs: o.statfs } : {}),
  });
  return { root, dir, bytes, net, installer, logs, version: join(dir, 'copilot', o.version ?? '1.0.0') };
}

// ---------------------------------------------------------------------------------------------------- installer

describe('runtime installer', () => {
  it('installs the package folder without the left-out files, marks executables runnable and writes the marker last', async () => {
    const { dir, installer, net, version } = await setup();
    expect(await installer.installed('copilot')).toBeNull();
    const progress: [number, number][] = [];
    const done = await installer.ensure('copilot', { signal: new AbortController().signal, onProgress: (r, t) => progress.push([r, t]) });

    expect(done).toEqual({ dir: version, executable: join(version, 'bin', 'run') });
    expect(net.requests.map((r) => r.url)).toEqual(['https://registry.example/fake-runtime-1.0.0.tgz']);
    // npm's package/ folder became the version folder; docs and voice stayed out.
    expect(await names(version)).toEqual(['.gitedit-installed.json', 'bin', 'lib', 'package.json', 'vendor']);
    expect(await readFile(join(version, 'bin', 'run'), 'utf8')).toBe('#!/bin/sh\necho runtime\n');
    expect(await readFile(join(version, 'lib', 'data.txt'), 'utf8')).toBe('data');
    expect(await exists(join(version, 'docs'))).toBe(false);
    expect(await names(join(version, 'vendor', 'x86'))).toEqual(['bin']);
    const marker = JSON.parse(await readFile(join(version, '.gitedit-installed.json'), 'utf8')) as Record<string, unknown>;
    expect(marker).toMatchObject({ runtime: 'copilot', version: '1.0.0', platform: 'linux-x64', executable: 'bin/run', package: 'fake-runtime@1.0.0' });
    // No temp files next to it; progress ends with every byte.
    expect(await names(join(dir, 'copilot'))).toEqual(['1.0.0']);
    const size = tgz(PACKAGE).length;
    expect(progress[0]).toEqual([0, size]);
    expect(progress.at(-1)).toEqual([size, size]);

    expect(await installer.installed('copilot')).toEqual(done);
    // Installed: ensure answers without a download.
    expect(await installer.ensure('copilot', { signal: new AbortController().signal })).toEqual(done);
    expect(net.requests).toHaveLength(1);
  });

  // Windows has no executable bits.
  it.skipIf(process.platform === 'win32')('sets the executable bits of the executable and of files packed with them', async () => {
    const { installer, version } = await setup([...PACKAGE, { path: 'package/bin/plain-exec', data: 'x', mode: 0o700 }], { executable: 'lib/data.txt' });
    await installer.ensure('copilot', { signal: new AbortController().signal });
    expect({
      run: await execBits(join(version, 'bin', 'run')),
      helper: await execBits(join(version, 'lib', 'helper')),
      ownerOnly: await execBits(join(version, 'bin', 'plain-exec')),
      executable: await execBits(join(version, 'lib', 'data.txt')),
      plain: await execBits(join(version, 'package.json')),
    }).toEqual({ run: 0o111, helper: 0o111, ownerOnly: 0o111, executable: 0o111, plain: 0 });
  });

  it('reads as not installed without the marker, for another platform, or without the executable, and installs again', async () => {
    const { installer, net, version } = await setup();
    await installer.ensure('copilot', { signal: new AbortController().signal });
    const markerFile = join(version, '.gitedit-installed.json');
    const marker = await readFile(markerFile, 'utf8');

    await rm(markerFile);
    expect(await installer.installed('copilot')).toBeNull();
    await writeFile(markerFile, marker.replace('linux-x64', 'linux-arm64'));
    expect(await installer.installed('copilot')).toBeNull();
    await writeFile(markerFile, marker);
    expect(await installer.installed('copilot')).not.toBeNull();
    await rm(join(version, 'bin', 'run'));
    expect(await installer.installed('copilot')).toBeNull();

    // A broken install is replaced as a whole.
    await writeFile(join(version, 'stray.txt'), 'from the broken install');
    const again = await installer.ensure('copilot', { signal: new AbortController().signal });
    expect(again.executable).toBe(join(version, 'bin', 'run'));
    expect(await exists(join(version, 'stray.txt'))).toBe(false);
    expect(net.requests).toHaveLength(2);
  });

  it('refuses a download that does not match the pinned integrity, and one longer than the pinned size', async () => {
    const wrong = await setup(PACKAGE, { integrity: sri(Buffer.from('something else')) });
    await expectCode(
      wrong.installer.ensure('copilot', { signal: new AbortController().signal }),
      'IO_ERROR',
      'The download of GitHub Copilot did not match the expected file. Try again.',
    );
    expect(await names(join(wrong.dir, 'copilot'))).toEqual([]);
    expect(await wrong.installer.installed('copilot')).toBeNull();

    const longer = await setup(PACKAGE, { size: 100, chunk: 64 });
    await expectCode(longer.installer.ensure('copilot', { signal: new AbortController().signal }), 'IO_ERROR', /did not match the expected file/);
    expect(await names(join(longer.dir, 'copilot'))).toEqual([]);
  });

  it('removes the temp file of a download that failed before the file was even open (a busy disk opens it late)', async () => {
    // The download fails at its second chunk (longer than the pinned size), while the temp file is not open yet. Before
    // the fix the failure was answered at once, the temp file removed (nothing there yet), and the stream then created
    // the file: a leftover `.download-*.tgz` (seen once in a full parallel test run). The open waits here for the log
    // of the failure, which the old code wrote after removing the temp file, or else for a moment: the time only
    // bounds how long the fixed installer waits, which answers only once the stream closed its file.
    const failed = gate();
    const opened = gate();
    fsHooks.beforeOpen = (path) =>
      path.includes('.download-') ? Promise.race([failed.promise, new Promise<void>((r) => setTimeout(r, 200))]) : Promise.resolve();
    fsHooks.opened = (path) => path.includes('.download-') && opened.open();
    const longer = await setup(PACKAGE, { size: 100, chunk: 64, onLog: (m) => m.includes('failed') && failed.open() });
    await expectCode(longer.installer.ensure('copilot', { signal: new AbortController().signal }), 'IO_ERROR', /did not match the expected file/);
    await opened.promise;
    // Whatever the stream did after the failure has happened by now.
    await new Promise((r) => setTimeout(r, 20));
    expect(await names(join(longer.dir, 'copilot'))).toEqual([]);
  });

  it('reports HTTP errors with their status and failed connections as NETWORK', async () => {
    const missing = await setup(PACKAGE, { status: 404 });
    const err = await expectCode(missing.installer.ensure('copilot', { signal: new AbortController().signal }), 'NETWORK', /registry\.example answered 404/);
    expect(err.retryable).toBe(false);
    expect(err.message).toBe('Could not download GitHub Copilot: registry.example answered 404. Try again later.');
    const busy = await setup(PACKAGE, { status: 503 });
    expect((await expectCode(busy.installer.ensure('copilot', { signal: new AbortController().signal }), 'NETWORK', /503/)).retryable).toBe(true);

    const offline = await setup(PACKAGE, { fail: true });
    await expectCode(
      offline.installer.ensure('copilot', { signal: new AbortController().signal }),
      'NETWORK',
      'Could not download GitHub Copilot. Check the connection and try again.',
    );
    expect(await names(join(offline.dir, 'copilot'))).toEqual([]);
  });

  it('is UNSUPPORTED on a platform the runtime has no build for, without downloading', async () => {
    const root = await tempDir();
    const bytes = tgz(PACKAGE);
    const net = server(bytes);
    const installer = createRuntimeInstaller({ dir: join(root, 'runtimes'), fetch: net.fetch, platform: 'linux', arch: 'ia32', manifest: manifestFor(bytes) });
    expect(await installer.installed('copilot')).toBeNull();
    await expectCode(
      installer.ensure('copilot', { signal: new AbortController().signal }),
      'UNSUPPORTED',
      'GitHub Copilot is not available for this computer (linux-ia32).',
    );
    await expectCode(
      installer.ensure('codex', { signal: new AbortController().signal }),
      'UNSUPPORTED',
      'Codex is not available for this computer (linux-ia32).',
    );
    expect(net.requests).toHaveLength(0);
  });

  it.each([
    ['a parent segment', 'package/../escaped.txt'],
    ['a parent segment deeper down', 'package/lib/../../escaped.txt'],
    ['an absolute path', '/tmp/escaped.txt'],
    ['a drive letter', 'C:/escaped.txt'],
    ['backslashes', 'package\\..\\escaped.txt'],
    ['an alternate data stream', 'package/bin/run:stream'],
  ])('refuses an archive with %s and leaves nothing behind', async (_what, path) => {
    const { root, dir, installer } = await setup([...PACKAGE, { path, data: 'evil' }]);
    await expectCode(installer.ensure('copilot', { signal: new AbortController().signal }), 'IO_ERROR', /holds a file outside its folder/);
    expect(await names(join(dir, 'copilot'))).toEqual([]);
    expect(await exists(join(root, 'escaped.txt'))).toBe(false);
    expect(await exists(join(dir, 'escaped.txt'))).toBe(false);
  });

  it('skips symlinks and hardlinks instead of creating them', async () => {
    const { installer, version, logs } = await setup([
      ...PACKAGE,
      { path: 'package/lib/passwd', type: '2', link: '/etc/passwd' },
      { path: 'package/lib/up', type: '2', link: '../../..' },
      { path: 'package/lib/hard', type: '1', link: 'package/lib/data.txt' },
    ]);
    await installer.ensure('copilot', { signal: new AbortController().signal });
    expect(await names(join(version, 'lib'))).toEqual(['data.txt', 'helper']);
    expect(logs.filter((l) => /skipped the (symlink|hardlink)/.test(l))).toHaveLength(3);
  });

  it('reads long paths from pax headers, GNU long names and the ustar prefix', async () => {
    const deep = 'package/a-rather-long-folder-name/another-rather-long-folder-name/and-a-third-one-to-pass-100-bytes';
    const items: Item[] = [
      ...PACKAGE,
      { path: `${deep}/written-with-a-pax-header.txt`, data: 'pax', long: 'pax' },
      { path: `${deep}/written-with-a-gnu-long-name.txt`, data: 'gnu', long: 'gnu' },
      { path: `${deep}/written-with-the-ustar-prefix.txt`, data: 'prefix', long: 'prefix' },
    ];
    for (const item of items.slice(-3)) expect(Buffer.byteLength(item.path)).toBeGreaterThan(100);
    const { installer, version } = await setup(items);
    await installer.ensure('copilot', { signal: new AbortController().signal });
    const folder = join(version, ...deep.split('/').slice(1));
    expect(await readFile(join(folder, 'written-with-a-pax-header.txt'), 'utf8')).toBe('pax');
    expect(await readFile(join(folder, 'written-with-a-gnu-long-name.txt'), 'utf8')).toBe('gnu');
    expect(await readFile(join(folder, 'written-with-the-ustar-prefix.txt'), 'utf8')).toBe('prefix');
  });

  it('refuses a damaged archive and one without the executable', async () => {
    const garbage = gzipSync(Buffer.alloc(2048, 7));
    const root = await tempDir();
    const damaged = createRuntimeInstaller({
      dir: join(root, 'runtimes'),
      fetch: server(garbage).fetch,
      platform: 'linux',
      arch: 'x64',
      manifest: manifestFor(garbage),
    });
    await expectCode(
      damaged.ensure('copilot', { signal: new AbortController().signal }),
      'IO_ERROR',
      'The download of GitHub Copilot could not be unpacked. Try again.',
    );
    expect(await names(join(root, 'runtimes', 'copilot'))).toEqual([]);

    const notGzip = Buffer.from('not a gzip file at all');
    const plain = createRuntimeInstaller({
      dir: join(root, 'runtimes'),
      fetch: server(notGzip).fetch,
      platform: 'linux',
      arch: 'x64',
      manifest: manifestFor(notGzip),
    });
    await expectCode(plain.ensure('copilot', { signal: new AbortController().signal }), 'IO_ERROR', /could not be unpacked/);

    const { installer, dir } = await setup(PACKAGE, { executable: 'bin/missing' });
    await expectCode(installer.ensure('copilot', { signal: new AbortController().signal }), 'IO_ERROR', /does not hold its program/);
    expect(await names(join(dir, 'copilot'))).toEqual([]);
  });

  it('shares one download between concurrent callers', async () => {
    const hold = gate();
    const { installer, net } = await setup(PACKAGE, { hold: hold.promise, chunk: 512 });
    const seen: number[][] = [[], []];
    const a = installer.ensure('copilot', { signal: new AbortController().signal, onProgress: (r) => seen[0]!.push(r) });
    const b = installer.ensure('copilot', { signal: new AbortController().signal, onProgress: (r) => seen[1]!.push(r) });
    // A caller hears progress once it waits for the download (one that joins late hears the last progress at once).
    await until(() => seen[0]!.length > 0 && seen[1]!.length > 0);
    hold.open();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual(rb);
    expect(net.requests).toHaveLength(1);
    expect(seen[0]!.at(-1)).toBe(tgz(PACKAGE).length);
    expect(seen[1]!.at(-1)).toBe(tgz(PACKAGE).length);
  });

  it('cancels: the only caller stops the download and its files go', async () => {
    const hold = gate();
    const { dir, installer, net } = await setup(PACKAGE, { hold: hold.promise, chunk: 512 });
    const ctrl = new AbortController();
    const p = installer.ensure('copilot', { signal: ctrl.signal, onProgress: (r) => r > 0 && ctrl.abort() });
    await expectCode(p, 'CANCELLED');
    expect(net.requests[0]!.signal?.aborted).toBe(true);
    // The last caller hears CANCELLED once the temp files are gone.
    expect(await names(join(dir, 'copilot'))).toEqual([]);
    expect(await installer.installed('copilot')).toBeNull();
    hold.open();
    await expectCode(installer.ensure('copilot', { signal: AbortSignal.abort() }), 'CANCELLED');
    expect(net.requests).toHaveLength(1);
  });

  it('cancels one caller without breaking the other; when every caller cancelled, the next ensure starts afresh', async () => {
    const hold = gate();
    const { dir, installer, net } = await setup(PACKAGE, { hold: hold.promise, chunk: 512 });
    const first = new AbortController();
    const heard = [false, false];
    const a = installer.ensure('copilot', { signal: first.signal, onProgress: () => (heard[0] = true) });
    const b = installer.ensure('copilot', { signal: new AbortController().signal, onProgress: () => (heard[1] = true) });
    // Both wait for the one download before a cancels.
    await until(() => net.requests.length === 1 && heard.every(Boolean));
    first.abort();
    await expectCode(a, 'CANCELLED');
    expect(net.requests[0]!.signal?.aborted).toBe(false);
    hold.open();
    expect((await b).executable).toMatch(/run$/);
    expect(net.requests).toHaveLength(1);

    const hold2 = gate();
    const again = await setup(PACKAGE, { hold: hold2.promise, chunk: 512 });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const heard2 = [false, false];
    const c = again.installer.ensure('copilot', { signal: c1.signal, onProgress: () => (heard2[0] = true) });
    const d = again.installer.ensure('copilot', { signal: c2.signal, onProgress: () => (heard2[1] = true) });
    await until(() => again.net.requests.length === 1 && heard2.every(Boolean));
    c1.abort();
    c2.abort();
    await expectCode(c, 'CANCELLED');
    await expectCode(d, 'CANCELLED');
    expect(again.net.requests[0]!.signal?.aborted).toBe(true);
    expect(await names(join(again.dir, 'copilot'))).toEqual([]);
    hold2.open();
    await again.installer.ensure('copilot', { signal: new AbortController().signal });
    expect(again.net.requests).toHaveLength(2);
    expect(await names(join(dir, 'copilot'))).toEqual(['1.0.0']);
  });

  it('replays the last progress to a caller that joins late, and survives a listener that throws or cancels from it', async () => {
    const hold = gate();
    const { installer, net, logs } = await setup(PACKAGE, { hold: hold.promise, chunk: 512 });
    const first = new AbortController();
    const seen: [number, number][] = [];
    const a = installer.ensure('copilot', { signal: first.signal, onProgress: (r, t) => seen.push([r, t]) });
    await until(() => seen.length > 0);

    // b joins the running download: it hears a's last progress before ensure() returns, and its listener throws.
    const heard: [number, number][] = [];
    const b = installer.ensure('copilot', {
      signal: new AbortController().signal,
      onProgress: (r, t) => {
        heard.push([r, t]);
        throw new Error('a broken listener');
      },
    });
    expect(heard).toEqual([seen.at(-1)]);
    expect(logs).toContain('ai runtime: a progress listener failed');
    // c cancels from the replayed progress: it gets CANCELLED instead of waiting forever.
    const third = new AbortController();
    await expectCode(installer.ensure('copilot', { signal: third.signal, onProgress: () => third.abort() }), 'CANCELLED');

    // b is still a caller that counts: a cancelling leaves the download running for it.
    first.abort();
    await expectCode(a, 'CANCELLED');
    expect(net.requests[0]!.signal?.aborted).toBe(false);
    hold.open();
    expect((await b).executable).toMatch(/run$/);
    expect(net.requests).toHaveLength(1);
  });

  it('counts two calls with the same progress function as two callers', async () => {
    const hold = gate();
    const { installer, net } = await setup(PACKAGE, { hold: hold.promise, holdFirst: true, chunk: 512 });
    const calls: [number, number][] = [];
    const shared = (r: number, t: number) => void calls.push([r, t]);
    const first = new AbortController();
    const a = installer.ensure('copilot', { signal: first.signal, onProgress: shared });
    const b = installer.ensure('copilot', { signal: new AbortController().signal, onProgress: shared });
    // No byte arrives before the hold opens, so the download reports once: two calls mean two callers heard it.
    await until(() => calls.length >= 2);
    first.abort();
    await expectCode(a, 'CANCELLED');
    expect(net.requests[0]!.signal?.aborted).toBe(false);
    hold.open();
    expect((await b).executable).toMatch(/run$/);
    expect(net.requests).toHaveLength(1);
  });

  it('cancels while unpacking: nothing of the install stays behind', async () => {
    const ctrl = new AbortController();
    const items: Item[] = [...PACKAGE.slice(0, 4), { path: 'package/lib/link', type: '2', link: 'data.txt' }, ...PACKAGE.slice(4)];
    // The skipped link is logged in the middle of unpacking, after files were written.
    const { dir, installer, net } = await setup(items, { onLog: (m) => m.includes('skipped the symlink') && ctrl.abort() });
    await expectCode(installer.ensure('copilot', { signal: ctrl.signal }), 'CANCELLED');
    expect(net.requests).toHaveLength(1);
    expect(await names(join(dir, 'copilot'))).toEqual([]);
    expect(await installer.installed('copilot')).toBeNull();
  });

  it('refuses an install that does not fit on the disk, after removing temp files of a killed install', async () => {
    const seen: string[][] = [];
    const { dir, installer, net } = await setup(PACKAGE, {
      statfs: async (at) => {
        seen.push(await names(at));
        return { bavail: 1n, bsize: 4096n };
      },
    });
    const root = join(dir, 'copilot');
    await mkdir(join(root, '.staging-0123456789ab', 'bin'), { recursive: true });
    await writeFile(join(root, '.download-0123456789ab.tgz'), 'partial');
    await mkdir(join(root, '0.9.0'));
    await expectCode(
      installer.ensure('copilot', { signal: new AbortController().signal }),
      'IO_ERROR',
      'There is not enough free space on the disk to install GitHub Copilot. It needs about 1 MB.',
    );
    // The leftovers went before the check; the older version stays until an install succeeds.
    expect(seen).toEqual([['0.9.0']]);
    expect(net.requests).toHaveLength(0);
  });

  it('reports an older install while the pinned version is not installed, and removes it once that is', async () => {
    const { dir, installer } = await setup(PACKAGE, { version: '1.0.0' });
    expect(await installer.previous('copilot')).toBeNull();
    await installer.ensure('copilot', { signal: new AbortController().signal });
    expect(await installer.previous('copilot')).toBeNull();
    // A folder without the marker (an install that broke off) is not an older install.
    await mkdir(join(dir, 'copilot', '0.5.0'));

    // The next app version pins 2.0.0.
    const bytes = tgz(PACKAGE);
    const net = server(bytes);
    const updated = createRuntimeInstaller({ dir, fetch: net.fetch, platform: 'linux', arch: 'x64', manifest: manifestFor(bytes, { version: '2.0.0' }) });
    expect(await updated.installed('copilot')).toBeNull();
    expect(await updated.previous('copilot')).toEqual({ version: '1.0.0' });
    await updated.ensure('copilot', { signal: new AbortController().signal });
    expect(await updated.previous('copilot')).toBeNull();
    expect(await names(join(dir, 'copilot'))).toEqual(['2.0.0']);

    const elsewhere = createRuntimeInstaller({ dir, fetch: net.fetch, platform: 'linux', arch: 'ia32', manifest: manifestFor(bytes) });
    expect(await elsewhere.previous('copilot')).toBeNull();
  });

  it('does not take the pinned version for an older install when its program went missing', async () => {
    // Security software removed the program of the installed pinned version: no update (the adapters would download the
    // same build on every look, without end), but an install for another architecture of that version still is one.
    const { dir, installer, version } = await setup(PACKAGE, { version: '1.0.0' });
    await installer.ensure('copilot', { signal: new AbortController().signal });
    await rm(join(version, 'bin', 'run'));
    expect(await installer.installed('copilot')).toBeNull();
    expect(await installer.previous('copilot')).toBeNull();
    // An older version next to it still counts.
    await mkdir(join(dir, 'copilot', '0.9.0'));
    await writeFile(
      join(dir, 'copilot', '0.9.0', '.gitedit-installed.json'),
      JSON.stringify({ runtime: 'copilot', version: '0.9.0', platform: 'linux-x64', integrity: 'sha512-old' }),
    );
    expect(await installer.previous('copilot')).toEqual({ version: '0.9.0' });
    await rm(join(dir, 'copilot', '0.9.0'), { recursive: true });
    // The same version built for another architecture (the x64 app replaced by the arm64 one) is an older install.
    const marker = join(version, '.gitedit-installed.json');
    await writeFile(marker, (await readFile(marker, 'utf8')).replace('linux-x64', 'linux-arm64'));
    expect(await installer.previous('copilot')).toEqual({ version: '1.0.0' });
  });

  it('remembers in a runtime home whether the user signed in from GitEdit.md', async () => {
    const home = join(await tempDir(), 'home');
    expect(await wasSignedIn(home)).toBe(false);
    await rememberSignedIn(home, true);
    expect(await wasSignedIn(home)).toBe(true);
    expect(await names(home)).toEqual([SIGNED_IN_FLAG]);
    await rememberSignedIn(home, false);
    expect(await wasSignedIn(home)).toBe(false);
    // Removing it twice, or where the home can not be written, only logs.
    await rememberSignedIn(home, false);
    const logs: string[] = [];
    await writeFile(join(home, 'file'), '');
    await rememberSignedIn(join(home, 'file', 'home'), true, (m) => logs.push(m));
    expect(logs).toHaveLength(1);
  });

  it('says in plain words why the files could not be written and keeps the system text in the cause', async () => {
    // A file where the runtimes folder should be: the system error names a path in the user's folder.
    const root = await tempDir();
    await writeFile(join(root, 'not-a-folder'), '');
    const bytes = tgz(PACKAGE);
    const blocked = createRuntimeInstaller({
      dir: join(root, 'not-a-folder', 'runtimes'),
      fetch: server(bytes).fetch,
      manifest: manifestFor(bytes),
      platform: 'linux',
      arch: 'x64',
    });
    const err = await expectCode(
      blocked.ensure('copilot', { signal: new AbortController().signal }),
      'IO_ERROR',
      'GitHub Copilot could not be installed. Try again.',
    );
    expect((err.cause as { code?: string }).code).toBe('ENOTDIR');

    // Errors the system gives while unpacking (thrown from the log of the skipped link, standing in for a failed write).
    const items: Item[] = [...PACKAGE, { path: 'package/lib/link', type: '2', link: 'data.txt' }];
    const cases = [
      ['EACCES', 'GitHub Copilot could not be installed because GitEdit.md is not allowed to write to its folder.'],
      ['EPERM', 'GitHub Copilot could not be installed because GitEdit.md is not allowed to write to its folder.'],
      ['EBUSY', 'GitHub Copilot could not be installed because another program is using its files. Try again in a moment.'],
      ['ENOSPC', 'There is not enough free space on the disk to install GitHub Copilot.'],
    ] as const;
    for (const [code, message] of cases) {
      const system = Object.assign(new Error(`${code}: failed, open '/home/someone/.config/GitEdit.md/ai/runtimes/copilot/x'`), { code });
      const { dir, installer } = await setup(items, {
        onLog: (m) => {
          if (m.includes('skipped the symlink')) throw system;
        },
      });
      const failed = await expectCode(installer.ensure('copilot', { signal: new AbortController().signal }), 'IO_ERROR', message);
      expect(failed.cause).toBe(system);
      expect(await names(join(dir, 'copilot'))).toEqual([]);
    }
  });

  it('removes older versions and leftovers of broken installs, also when the pinned version is already installed', async () => {
    const { dir, installer } = await setup(PACKAGE, { version: '2.0.0' });
    await mkdir(join(dir, 'copilot', '1.0.0', 'bin'), { recursive: true });
    await writeFile(join(dir, 'copilot', '1.0.0', 'bin', 'run'), 'old');
    await mkdir(join(dir, 'copilot', '.staging-0123456789ab'), { recursive: true });
    await writeFile(join(dir, 'copilot', '.download-0123456789ab.tgz'), 'partial');
    await installer.ensure('copilot', { signal: new AbortController().signal });
    expect(await names(join(dir, 'copilot'))).toEqual(['2.0.0']);

    // Another installer (a later app start) finds 2.0.0 installed and an old folder that could not be removed before.
    await mkdir(join(dir, 'copilot', '1.5.0'), { recursive: true });
    const bytes = tgz(PACKAGE);
    const later = createRuntimeInstaller({
      dir,
      fetch: server(bytes).fetch,
      platform: 'linux',
      arch: 'x64',
      manifest: manifestFor(bytes, { version: '2.0.0' }),
    });
    await later.ensure('copilot', { signal: new AbortController().signal });
    expect(await names(join(dir, 'copilot'))).toEqual(['2.0.0']);
  });

  it('describes the download for messages', () => {
    expect(aboutMegabytes(61_795_821)).toBe('about 62 MB');
    expect(aboutMegabytes(10)).toBe('about 1 MB');
    const copilot = runtimeDownload('copilot', { platform: 'win32', arch: 'x64' });
    expect(copilot).toMatchObject({ name: 'GitHub Copilot', platform: 'win32-x64', label: expect.stringMatching(/^about \d+ MB$/) });
    expect(runtimeDownload('codex', { platform: 'linux', arch: 'ia32' })).toMatchObject({ name: 'Codex', bytes: null, label: null });
  });
});

// ---------------------------------------------------------------------------------------------------- manifest

describe('ai-runtimes.json', () => {
  const PLATFORMS = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];

  it('pins the Copilot runtime to the version of @github/copilot-sdk in package.json', async () => {
    const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    // A dependency or a dev dependency (the host bundle inlines the SDK either way).
    const sdk = pkg.dependencies?.['@github/copilot-sdk'] ?? pkg.devDependencies?.['@github/copilot-sdk'];
    expect(sdk).toMatch(/^\d+\.\d+\.\d+$/);
    expect(RUNTIME_MANIFEST.copilot.version).toBe(sdk);
    for (const [platform, build] of Object.entries(RUNTIME_MANIFEST.copilot.platforms)) {
      expect(build.package).toBe(`@github/copilot-sdk-${platform}@${sdk}`);
      expect(build.tarball).toBe(`https://registry.npmjs.org/@github/copilot-sdk-${platform}/-/copilot-sdk-${platform}-${sdk}.tgz`);
    }
    for (const [platform, build] of Object.entries(RUNTIME_MANIFEST.codex.platforms)) {
      expect(build.package).toBe(`@openai/codex@${RUNTIME_MANIFEST.codex.version}-${platform}`);
      expect(build.tarball).toBe(`https://registry.npmjs.org/@openai/codex/-/codex-${RUNTIME_MANIFEST.codex.version}-${platform}.tgz`);
    }
  });

  it('has, for every platform of both runtimes, a sha512 integrity, a size and a safe executable path that is not left out', () => {
    for (const kind of ['copilot', 'codex'] as const) {
      const entry = RUNTIME_MANIFEST[kind];
      expect(Object.keys(entry.platforms).sort()).toEqual([...PLATFORMS].sort());
      const leftOut = pathMatcher(entry.leaveOut);
      for (const [platform, build] of Object.entries(entry.platforms)) {
        expect({ kind, platform, integrity: build.integrity }).toEqual({ kind, platform, integrity: expect.stringMatching(/^sha512-[A-Za-z0-9+/]{86}==$/) });
        expect(build.size).toBeGreaterThan(1_000_000);
        expect(build.unpackedSize).toBeGreaterThan(build.size);
        expect(entrySegments(build.executable)?.join('/')).toBe(build.executable);
        expect(build.executable.endsWith('.exe')).toBe(platform.startsWith('win32'));
        expect(leftOut(build.executable, false)).toBe(false);
      }
    }
    expect(RUNTIME_MANIFEST.codex.leaveOut).toContain('vendor/*/codex-resources/voice/**');
    // Copilot's platform package stays whole, as GitHub tests it.
    expect(RUNTIME_MANIFEST.copilot.leaveOut).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------- tar reader

describe('tar reader', () => {
  async function entries(bytes: Uint8Array, chunk = 100): Promise<{ entry: TarEntry; text: string }[]> {
    const out: { entry: TarEntry; text: string }[] = [];
    async function* source() {
      for (let at = 0; at < bytes.length; at += chunk) yield bytes.subarray(at, at + chunk);
    }
    await readTar(source(), async (entry, body) => {
      let text = '';
      if (entry.path.endsWith('.txt')) for await (const part of body) text += Buffer.from(part).toString('utf8');
      out.push({ entry, text });
    });
    return out;
  }

  it('reads entries in pieces of any size, skipping bodies nobody reads', async () => {
    const archive = tar([
      { path: 'package/a.txt', data: 'x'.repeat(1300) },
      { path: 'package/skipped.bin', data: 'y'.repeat(700) },
      { path: 'package/dir/', type: '5' },
      { path: 'package/b.txt', data: 'bee', mode: 0o755 },
    ]);
    for (const chunk of [1, 7, 512, 100_000]) {
      const got = await entries(archive, chunk);
      expect(got.map((g) => [g.entry.path, g.entry.type, g.entry.size])).toEqual([
        ['package/a.txt', 'file', 1300],
        ['package/skipped.bin', 'file', 700],
        ['package/dir/', 'directory', 0],
        ['package/b.txt', 'file', 3],
      ]);
      expect(got[0]!.text).toBe('x'.repeat(1300));
      expect(got[3]!.text).toBe('bee');
      expect(got[3]!.entry.mode).toBe(0o755);
    }
  });

  it('applies a pax size record and rejects damaged or truncated archives', async () => {
    const data = Buffer.from('sized by pax');
    const records = Buffer.from(paxRecord('size', String(data.length)));
    const withPax = Buffer.concat([
      header('PaxHeaders/x', { size: records.length, mode: 0o644, type: 'x' }),
      padded(records),
      header('package/p.txt', { size: 0, mode: 0o644, type: '0' }),
      padded(data),
      Buffer.alloc(1024),
    ]);
    const got = await entries(withPax);
    expect(got.map((g) => [g.entry.path, g.text])).toEqual([['package/p.txt', 'sized by pax']]);

    const good = tar([{ path: 'package/a.txt', data: 'hello' }]);
    const damaged = Buffer.from(good);
    damaged[10] = damaged[10]! ^ 0xff;
    await expect(entries(damaged)).rejects.toBeInstanceOf(TarError);
    await expect(entries(good.subarray(0, 600))).rejects.toThrow(/ends in the middle/);
  });

  it('tells safe entry paths and matches leave-out patterns', () => {
    expect(entrySegments('package/./bin//run')).toEqual(['package', 'bin', 'run']);
    expect(entrySegments('package/')).toEqual(['package']);
    const bad = ['../x', 'a/../b', '/abs', 'C:/x', 'c:x', 'a\\b', 'a/b:c', 'a\0b'];
    expect(bad.map((p) => [p, entrySegments(p)])).toEqual(bad.map((p) => [p, null]));

    const m = pathMatcher(['vendor/*/codex-resources/voice/**', 'README.md', 'copilot-sdk/**/*.d.ts']);
    expect(m('vendor/x86_64-pc-windows-msvc/codex-resources/voice/lib/gst.dll', false)).toBe(true);
    expect(m('vendor/x86_64-pc-windows-msvc/codex-resources/voice', true)).toBe(true);
    expect(m('vendor/x86_64-pc-windows-msvc/codex-resources/voice', false)).toBe(false);
    expect(m('vendor/x86_64-pc-windows-msvc/codex-resources/bwrap', false)).toBe(false);
    expect(m('vendor/x86_64-pc-windows-msvc/bin/codex.exe', false)).toBe(false);
    expect(m('README.md', false)).toBe(true);
    expect(m('docs/README.md', false)).toBe(false);
    expect(m('copilot-sdk/index.d.ts', false)).toBe(true);
    expect(m('copilot-sdk/generated/rpc.d.ts', false)).toBe(true);
    expect(m('copilot-sdk/index.js', false)).toBe(false);
  });
});

describe('renameFolder (D-42: security software holds the new executables)', () => {
  const refused = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

  it('tries a refused rename again with growing waits until it goes through', async () => {
    let calls = 0;
    const waits: number[] = [];
    await renameFolder('a', 'b', 'Codex', new AbortController().signal, {
      rename: async () => {
        if (++calls < 4) throw refused(calls === 2 ? 'EBUSY' : 'EPERM');
      },
      sleep: async (ms) => void waits.push(ms),
    });
    expect(calls).toBe(4);
    expect(waits).toEqual([100, 200, 300]);
  });

  it('gives up after the time limit and says that security software still checks the files', async () => {
    const waits: number[] = [];
    const err = await renameFolder('a', 'b', 'Codex', new AbortController().signal, {
      rename: async () => {
        throw refused('EACCES');
      },
      sleep: async (ms) => void waits.push(ms),
      limitMs: 60_000,
    }).catch((e: unknown) => e);
    expect(isGitEditError(err) && err.code).toBe('IO_ERROR');
    expect((err as GitEditError).message).toBe('Codex could not be installed: security software is still checking its files. Try again in a minute.');
    expect(waits.reduce((a, b) => a + b, 0)).toBe(60_000);
    expect(Math.max(...waits)).toBe(2000);
  });

  it('stops waiting when the install is cancelled, and passes other errors on at once', async () => {
    const ctrl = new AbortController();
    const cancelledErr = await renameFolder('a', 'b', 'Codex', ctrl.signal, {
      rename: async () => {
        throw refused('EPERM');
      },
      sleep: async () => ctrl.abort(),
    }).catch((e: unknown) => e);
    expect(isGitEditError(cancelledErr) && cancelledErr.code).toBe('CANCELLED');
    let calls = 0;
    const other = await renameFolder('a', 'b', 'Codex', new AbortController().signal, {
      rename: async () => {
        calls++;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      sleep: async () => {},
    }).catch((e: unknown) => e);
    expect((other as { code?: string }).code).toBe('ENOENT');
    expect(calls).toBe(1);
  });
});
