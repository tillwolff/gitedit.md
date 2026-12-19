/**
 * The local folder mode's known problems (the web plan's table, F59), each checked again against real git: the web
 * engine on a repository desktop git made, compared with the CLI engine on the same folder. Findings:
 * packages/git/web-git-parity.md, "Local folder mode".
 */
import { readFileSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CliRepo, StatusEntry } from '../src/index';
import { createIsoGitFs, type IsoGitFs } from '../src/web/fs';
import { indexFileInfo, indexV4AsV3, readIndexEntries } from '../src/web/index-file';
import {
  attributesNormalizeAll,
  createLocalIsoGitFs,
  inspectLocalRepository,
  lineEndingOnlyChanges,
  looksLikeCrlfCheckout,
  parseGitConfig,
} from '../src/web/local';
import { gitTrue } from '../src/web/git-bool';
import { webStatus } from '../src/web/status';
import { cleanupTempDirs, createTestFileSystem, git, gitTry, initRepo, isolatedGitEnv, openRepo, tempDir, writeFiles } from './helpers/node';

beforeAll(() => {
  isolatedGitEnv();
});
const repos: CliRepo[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

/** git's environment with one more config value, as the user's global or system config would set it. */
const withConfig = (key: string, value: string) => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value });

async function cliStatus(dir: string, env: Record<string, string> = {}): Promise<StatusEntry[]> {
  const { repo } = await openRepo(dir, { env: { ...isolatedGitEnv(), ...env } });
  repos.push(repo);
  return repo.status();
}

const isoFs = async (dir: string): Promise<IsoGitFs> => createIsoGitFs(await createTestFileSystem(dir));

function norm(entries: readonly StatusEntry[]) {
  return entries.map((e) => ({
    path: e.path,
    kind: e.kind,
    index: e.index,
    worktree: e.worktree,
    ...(e.origPath ? { origPath: e.origPath } : {}),
    ...(e.kind === 'tracked' ? { headOid: e.headOid, indexOid: e.indexOid } : {}),
  }));
}

const pages = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`docs/page-${i}.md`, `# Page ${i}\n\nText.\n`]));

describe('line endings: a checkout made with core.autocrlf=true in the global config', () => {
  /** A repository committed with LF, cloned the way Git for Windows clones it (autocrlf from the system config). */
  function windowsCheckout(extra: Record<string, string> = {}): string {
    const src = initRepo({ ...pages(20), ...extra });
    const dir = nodePath.join(tempDir('gelocal-crlf-'), 'wt');
    git(src, ['-c', 'core.autocrlf=true', 'clone', '-q', src, dir]);
    return dir;
  }
  const autocrlfTrue = withConfig('core.autocrlf', 'true');

  it('git sees no change; the web engine alone sees every file as changed (the plan: 320 against 20)', async () => {
    const dir = windowsCheckout();
    expect(await cliStatus(dir, autocrlfTrue)).toEqual([]);
    const raw = await webStatus({ fs: await isoFs(dir), dir: '/', execBit: false });
    expect(raw.filter((e) => e.worktree === 'modified')).toHaveLength(20);
    // Found: every one of them differs only in line endings, so the checkout is recognised.
    const found = await lineEndingOnlyChanges(await isoFs(dir), raw);
    expect(found.checked).toBe(20);
    expect(found.paths).toHaveLength(20);
    expect(looksLikeCrlfCheckout(found)).toBe(true);
  });

  it('with the setting added for the browser, the web engine matches git, real edits included', async () => {
    const dir = windowsCheckout({ 'crlf-in-index.txt': 'one\r\ntwo\r\n' });
    // A real edit (CRLF like the rest of the checkout) and a file git checked in with CRLF (left alone by autocrlf).
    writeFiles(dir, { 'docs/page-3.md': '# Page 3\r\n\r\nText, edited.\r\n' });
    const fs = createLocalIsoGitFs(await isoFs(dir), { autocrlf: () => 'true', readOnly: true });
    const expected = norm(await cliStatus(dir, autocrlfTrue));
    expect(expected.map((e) => e.path)).toEqual(['docs/page-3.md']);
    expect(norm(await webStatus({ fs, dir: '/', execBit: false }))).toEqual(expected);
  });

  it('a repository whose own config sets core.autocrlf keeps it (git: the repository wins over the global config)', async () => {
    const dir = windowsCheckout();
    git(dir, ['config', 'core.autocrlf', 'false']);
    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.autocrlf).toBe('false');
    // git with the global setting and this repository's own (GIT_CONFIG_COUNT would outrank the repository's config).
    const expected = norm(await cliStatus(dir));
    expect(expected).toHaveLength(20);
    const fs = createLocalIsoGitFs(await isoFs(dir), { autocrlf: () => 'true' });
    expect(norm(await webStatus({ fs, dir: '/', execBit: false }))).toEqual(expected);
  });

  it('one file saved with CRLF on purpose in an LF checkout is a change, as in git, and is not taken for a CRLF checkout', async () => {
    const dir = initRepo(pages(20));
    writeFiles(dir, { 'docs/page-1.md': '# Page 1\r\n\r\nText.\r\n' });
    const raw = await webStatus({ fs: await isoFs(dir), dir: '/', execBit: false });
    expect(norm(raw)).toEqual(norm(await cliStatus(dir)));
    const found = await lineEndingOnlyChanges(await isoFs(dir), raw);
    expect(found.paths).toEqual(['docs/page-1.md']);
    expect(looksLikeCrlfCheckout(found)).toBe(false);
  });

  it('`* text=auto eol=crlf` in .gitattributes: git checks out CRLF and sees no change; the web engine does with the setting added', async () => {
    const src = initRepo({ ...pages(5), '.gitattributes': '* text=auto eol=crlf\n' });
    const dir = nodePath.join(tempDir('gelocal-attr-'), 'wt');
    git(src, ['clone', '-q', src, dir]);
    expect(await cliStatus(dir)).toEqual([]);
    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.attributesNormalize).toBe(true);
    expect((await webStatus({ fs: await isoFs(dir), dir: '/', execBit: false })).length).toBe(6);
    const fs = createLocalIsoGitFs(await isoFs(dir), { autocrlf: () => 'true' });
    expect(await webStatus({ fs, dir: '/', execBit: false })).toEqual([]);
  });

  it('`* text=auto` and a file saved with CRLF after the checkout: git shows it changed until it is staged, the web engine with the setting does not (a difference git itself calls no change in `git diff`)', async () => {
    const dir = initRepo({ ...pages(2), '.gitattributes': '* text=auto\n' });
    writeFiles(dir, { 'docs/page-0.md': '# Page 0\r\n\r\nText.\r\n' });
    expect(norm(await cliStatus(dir)).map((e) => e.path)).toEqual(['docs/page-0.md']);
    expect(git(dir, ['diff', '--stat'])).toBe('');
    const fs = createLocalIsoGitFs(await isoFs(dir), { autocrlf: () => 'true' });
    expect(await webStatus({ fs, dir: '/', execBit: false })).toEqual([]);
  });

  it('takes a folder for a CRLF checkout only when at least 3 files and 80% of the changed ones differ only in CRLF', () => {
    const r = (paths: number, checked: number) => ({ checked, paths: Array.from({ length: paths }, (_, i) => `p${i}`) });
    expect(looksLikeCrlfCheckout(r(2, 2))).toBe(false);
    expect(looksLikeCrlfCheckout(r(3, 3))).toBe(true);
    expect(looksLikeCrlfCheckout(r(8, 10))).toBe(true);
    expect(looksLikeCrlfCheckout(r(7, 10))).toBe(false);
  });

  it('reads the attribute lines that convert every file', () => {
    expect(attributesNormalizeAll('* text=auto\n')).toBe(true);
    expect(attributesNormalizeAll('*   text   eol=lf\n*.png binary\n')).toBe(true);
    expect(attributesNormalizeAll('* eol=crlf')).toBe(true);
    expect(attributesNormalizeAll('*.md text\n')).toBe(false);
    expect(attributesNormalizeAll('* text=auto\n* -text\n')).toBe(false);
    expect(attributesNormalizeAll('# * text\n')).toBe(false);
    expect(attributesNormalizeAll(null)).toBe(false);
  });
});

describe('index formats', () => {
  it('version 4 (feature.manyFiles): isomorphic-git refuses it; read as version 3, status matches git', async () => {
    const dir = initRepo({ ...pages(12), 'docs/deep/nested/folder/page.md': '# Deep\n' });
    writeFiles(dir, { 'docs/page-2.md': '# Page 2, staged\n', 'docs/new.md': '# New\n' });
    git(dir, ['add', 'docs/page-2.md', 'docs/new.md']);
    writeFiles(dir, { 'docs/page-5.md': '# Page 5, unstaged\n', 'notes.md': '# Untracked\n' });
    git(dir, ['update-index', '--index-version', '4']);
    const index = new Uint8Array(await (await isoFs(dir)).promises.readFile('/.git/index').then((b) => b as Uint8Array));
    expect(indexFileInfo(index)?.version).toBe(4);
    await expect(webStatus({ fs: await isoFs(dir), dir: '/', execBit: false })).rejects.toThrow(/version/i);

    const v3 = (await indexV4AsV3(index))!;
    expect(indexFileInfo(v3)?.version).toBe(3);
    expect(readIndexEntries(v3)).toEqual(readIndexEntries(index));
    expect(await indexV4AsV3(v3)).toBeNull();

    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.problems.filter((p) => p.blocking)).toEqual([]);
    const fs = createLocalIsoGitFs(await isoFs(dir), { readOnly: true });
    expect(norm(await webStatus({ fs, dir: '/', execBit: false }))).toEqual(norm(await cliStatus(dir)));
  });

  it('a truncated or broken index is refused as unreadable, never with a bare RangeError (review of PR 123)', async () => {
    const header = (version: number, count: number, extra = 0) => {
      const b = new Uint8Array(12 + extra + 20);
      b.set(new TextEncoder().encode('DIRC'));
      new DataView(b.buffer).setUint32(4, version);
      new DataView(b.buffer).setUint32(8, count);
      return b;
    };
    expect(indexFileInfo(header(2, 1, 8))).toEqual({ version: 2, extensions: [], skipWorktree: false, assumeUnchanged: false });
    expect(indexFileInfo(header(4, 3, 70))).toEqual({ version: 4, extensions: [], skipWorktree: false, assumeUnchanged: false });
    await expect(indexV4AsV3(header(4, 1, 8))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    // A strip count of 5 varint bytes overflows to a negative number: refused, not read as a path.
    const v4 = header(4, 1, 62 + 6);
    v4[12 + 62] = 0xff;
    v4.fill(0xff, 12 + 63, 12 + 66);
    v4[12 + 66] = 0x7f;
    await expect(indexV4AsV3(v4)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(() => readIndexEntries(v4)).toThrow(/not readable/);
  });

  it('a split index (core.splitIndex) does not open', async () => {
    const dir = initRepo(pages(3));
    git(dir, ['update-index', '--split-index']);
    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.problems.map((p) => [p.code, p.blocking])).toEqual([['split-index', true]]);
  });

  it('a sparse index does not open; a plain sparse checkout does', async () => {
    const dir = initRepo({ ...pages(3), 'src/a.ts': 'a\n', 'src/b/c.ts': 'c\n' });
    git(dir, ['sparse-checkout', 'set', '--cone', 'docs']);
    expect((await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 })).problems).toEqual([]);
    git(dir, ['sparse-checkout', 'set', '--cone', '--sparse-index', 'docs']);
    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.problems.map((p) => [p.code, p.blocking])).toEqual([['sparse-index', true]]);
  });
});

describe('repository formats', () => {
  it('SHA-256 repositories do not open', async () => {
    const dir = tempDir('gelocal-sha256-');
    git(dir, ['init', '-q', '--object-format=sha256']);
    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.problems.map((p) => [p.code, p.blocking])).toEqual([['sha256', true]]);
  });

  it('reftable repositories do not open (git 2.45 and later)', async (ctx) => {
    const dir = tempDir('gelocal-reftable-');
    if (gitTry(dir, ['init', '-q', '--ref-format=reftable']).status !== 0) ctx.skip();
    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.problems.map((p) => [p.code, p.blocking])).toEqual([['reftable', true]]);
  });

  it('a linked worktree does not open: its git folder is outside the folder the browser may read', async () => {
    const dir = initRepo(pages(2));
    const wt = nodePath.join(tempDir('gelocal-wt-'), 'feature');
    git(dir, ['worktree', 'add', '-q', '-b', 'feature', wt]);
    const insp = await inspectLocalRepository(await isoFs(wt), { maxPackBytes: 1e9 });
    expect(insp.problems.map((p) => [p.code, p.blocking])).toEqual([['linked-worktree', true]]);
    // The main folder opens.
    expect((await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 })).problems).toEqual([]);
  });

  it('packs above the limit do not open (isomorphic-git holds a whole pack in memory)', async () => {
    const dir = initRepo(pages(30));
    git(dir, ['gc', '-q']);
    const fs = await isoFs(dir);
    const packs = (await fs.promises.readdir('/.git/objects/pack')).filter((n) => n.endsWith('.pack'));
    const size = (await fs.promises.stat(`/.git/objects/pack/${packs[0]}`)).size;
    expect((await inspectLocalRepository(fs, { maxPackBytes: size })).problems).toEqual([]);
    const insp = await inspectLocalRepository(fs, { maxPackBytes: size - 1 });
    expect(insp.problems.map((p) => [p.code, p.blocking])).toEqual([['large-pack', true]]);
  });

  it('hooks, signing and submodules open, with what the browser cannot do', async () => {
    const dir = initRepo({ ...pages(2), '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n' });
    writeFileSync(nodePath.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
    git(dir, ['config', 'commit.gpgsign', 'true']);
    const insp = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 1e9 });
    expect(insp.problems.map((p) => [p.code, p.blocking])).toEqual([
      ['submodules', false],
      ['hooks', false],
      ['signing', false],
    ]);
  });
});

describe('writes', () => {
  it('git refuses to write the index while index.lock exists, so a lock the browser holds keeps desktop git out', async () => {
    const dir = initRepo(pages(2));
    writeFiles(dir, { 'docs/page-0.md': '# Changed\n', '.git/index.lock': '' });
    const r = gitTry(dir, ['add', 'docs/page-0.md']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/index\.lock/);
  });

  it('the read-only file system refuses every write and changes nothing', async () => {
    const dir = initRepo(pages(2));
    const fs = createLocalIsoGitFs(await isoFs(dir), { readOnly: true });
    await expect(fs.promises.writeFile('/.git/index', new Uint8Array())).rejects.toMatchObject({ code: 'READ_ONLY' });
    await expect(fs.promises.unlink('/docs/page-0.md')).rejects.toMatchObject({ code: 'READ_ONLY' });
    await expect(fs.promises.mkdir('/x')).rejects.toMatchObject({ code: 'READ_ONLY' });
    expect(git(dir, ['status', '--porcelain'])).toBe('');
  });

  it('the setting added for the browser is never written into the folder', async () => {
    const dir = initRepo(pages(2));
    const before = git(dir, ['config', '--local', '--list']);
    const fs = createLocalIsoGitFs(await isoFs(dir), { autocrlf: () => 'true' });
    expect(await fs.promises.readFile('/.git/config', 'utf8')).toMatch(/^\[core\]\n\tautocrlf = true\n/);
    expect(git(dir, ['config', '--local', '--list'])).toBe(before);
  });
});

describe('a setting that is true or false', () => {
  // P11 of the review of the round 3 fixes: `core.ignorecase = 2` is true for git and for the ignore reader, and was
  // false here, where the attributes reader of a folder gets it from.
  const VALUES = ['true', 'TRUE', 'yes', 'On', '1', '2', '-1', '+3', '007', '0x10', '1k', '2M', 'false', 'no', 'off', '0', '00', '0x0', '0k', '-0', ''];

  it('is read as `git config --type=bool` reads it', () => {
    const dir = tempDir('gebool-');
    git(dir, ['init', '-q']);
    for (const value of VALUES) {
      writeFileSync(nodePath.join(dir, '.git/config'), `[core]\n\tignorecase = ${value}\n`);
      const read = gitTry(dir, ['config', '--type=bool', '--get', 'core.ignorecase']);
      expect({ value, status: read.status, on: gitTrue(value) }).toEqual({ value, status: 0, on: read.stdout.trim() === 'true' });
    }
    // What git refuses is false here, and so are a key that is not set and a value read as `null`.
    for (const value of ['maybe', '1x', 'k', '0x', '1.5', '--1', 'true false']) {
      writeFileSync(nodePath.join(dir, '.git/config'), `[core]\n\tignorecase = ${value}\n`);
      const refused = gitTry(dir, ['config', '--type=bool', '--get', 'core.ignorecase']).status !== 0;
      expect({ value, refused, on: gitTrue(value) }).toEqual({ value, refused: true, on: false });
    }
    expect([gitTrue(undefined), gitTrue(null), gitTrue(' yes ')]).toEqual([false, false, true]);
  });

  it('reaches what a folder says about itself: core.ignorecase = 2, and a key without a value', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const config = nodePath.join(dir, '.git/config');
    const base = readFileSync(config, 'utf8').replace(/^\s*ignorecase.*\n/gm, '');
    for (const [line, on] of [
      ['ignorecase = 2', true],
      ['ignorecase', true],
      ['ignorecase = 0', false],
      ['ignorecase = no', false],
    ] as const) {
      writeFileSync(config, `${base}[core]\n\t${line}\n`);
      const inspection = await inspectLocalRepository(await isoFs(dir), { maxPackBytes: 512 * 1024 * 1024 });
      expect({ line, ignoreCase: inspection.ignoreCase }).toEqual({ line, ignoreCase: on });
    }
  });
});

describe('parseGitConfig', () => {
  it('reads sections, subsections, booleans and comments; the last value wins', () => {
    const c = parseGitConfig(
      '[core]\n\trepositoryformatversion = 1\n\tbare\n[extensions]\n\tobjectFormat = sha256 ; comment\n[remote "origin"]\n\turl = "https://x.test/a.git"\n[core]\n\tautocrlf = input\n',
    );
    expect(c.get('core.repositoryformatversion')).toBe('1');
    expect(c.get('core.bare')).toBe('true');
    expect(c.get('extensions.objectformat')).toBe('sha256');
    expect(c.get('remote.origin.url')).toBe('https://x.test/a.git');
    expect(c.get('core.autocrlf')).toBe('input');
    // Long runs of whitespace and comment characters read in linear time (CodeQL: no backtracking expressions).
    const long = parseGitConfig(`[core]\n\tA=${'\t'.repeat(100_000)}x\n${'\t#'.repeat(100_000)}\n[remote "a\\"b"]\n\turl = u`);
    expect(long.get('core.a')).toBe('x');
    expect(long.get('remote.a"b.url')).toBe('u');
  });
});
