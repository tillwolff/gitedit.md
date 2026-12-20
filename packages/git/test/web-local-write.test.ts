/**
 * The local folder mode's write phase (F59, D-61), checked against real git: the attributes and line endings files get
 * when the browser writes them back into a folder desktop git checked out, commits and branch changes made there by
 * the web engine, the guard every write in the git folder passes, and what keeps git in the browser read-only.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import * as iso from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { cpSync } from 'node:fs';
import {
  createAttributeReader,
  fromWorktreeEol,
  lfsPointerMatches,
  needsFilter,
  toWorktreeEol,
  type EolSettings,
  type PathAttributes,
} from '../src/web/attributes';
import { createIsoGitFs } from '../src/web/fs';
import { createLocalIsoGitFs, inspectLocalRepository, localGitWriteBlocker } from '../src/web/local';
import { webStatus } from '../src/web/status';
import { createWebRepoWriter, type WebRepoWriter } from '../src/web/writer';
import { cleanupTempDirs, createTestFileSystem, git, gitTry, initRepo, isolatedGitEnv, isWindows, tempDir, writeFiles } from './helpers/node';

beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  await cleanupTempDirs();
});

const NATIVE: 'lf' | 'crlf' = isWindows ? 'crlf' : 'lf';

/** A blob or a file's bytes, as git has them. */
function gitBytes(cwd: string, args: readonly string[]): Uint8Array {
  isolatedGitEnv();
  return new Uint8Array(execFileSync('git', [...args], { cwd, env: process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
}

const fileBytes = (dir: string, p: string) => new Uint8Array(readFileSync(nodePath.join(dir, ...p.split('/'))));
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const attributesOf = (dir: string) => {
  const file = async (p: string) => {
    try {
      return readFileSync(nodePath.join(dir, ...p.split('/')), 'utf8');
    } catch {
      return null;
    }
  };
  return Object.assign(createAttributeReader(file), { file });
};

/** git's own answer: `git check-attr text eol filter` as {@link PathAttributes}. */
function checkAttr(dir: string, paths: readonly string[]): Map<string, PathAttributes> {
  const out = new Map<string, Record<string, unknown>>();
  for (const line of git(dir, ['check-attr', 'text', 'eol', 'filter', '--', ...paths]).split('\n')) {
    const m = /^(.*): (text|eol|filter): (.*)$/.exec(line);
    if (!m) continue;
    const [, path, attr, value] = m as unknown as [string, string, string, string];
    const a = out.get(path) ?? {};
    if (attr === 'text' && value !== 'unspecified') a['text'] = value === 'set' ? true : value === 'unset' ? false : value;
    if (attr === 'eol' && value !== 'unspecified') a['eol'] = value;
    if (attr === 'filter' && value !== 'unspecified') a['filter'] = value === 'unset' ? false : value;
    out.set(path, a);
  }
  return out as Map<string, PathAttributes>;
}

describe('attributes as git reads them', () => {
  it('match `git check-attr` across nested files, anchored and basename patterns, macros and info/attributes', async () => {
    const dir = initRepo({
      '.gitattributes': [
        '* text=auto',
        '*.sh eol=lf',
        '*.bat text eol=crlf',
        '*.png binary',
        '/docs/legacy/** -text',
        'images/*.jpg filter=lfs diff=lfs merge=lfs -text',
        '[attr]mine text',
        '[attr]lfsy filter=lfs diff=lfs merge=lfs -text',
        '*.mine mine',
        '*.psd lfsy',
        '*.both mine -text',
        '*.unset -mine',
        '# a comment',
        'build/ -text',
        '',
      ].join('\n'),
      // A macro defined in a nested file: git ignores the definition.
      'docs/.gitattributes': '*.md eol=crlf\nraw.md !text\nsub/*.txt -text\n[attr]nested text\n*.nest nested\n',
      'README.md': '# Hi\n',
    });
    writeFiles(dir, { '.git/info/attributes': 'override.txt -text\n*.bat -text\n' });
    const paths = [
      'README.md',
      'run.sh',
      'tools/run.sh',
      'x.bat',
      'logo.png',
      'assets/logo.png',
      'docs/legacy/old.md',
      'docs/legacy/deep/a.md',
      'docs/a.md',
      'docs/raw.md',
      'docs/sub/a.txt',
      'docs/sub/deeper/a.txt',
      'images/a.jpg',
      'images/sub/a.jpg',
      'override.txt',
      'build/out.txt',
      'docs/x.sh',
      'a.mine',
      'art/x.psd',
      'x.both',
      'x.unset',
      'docs/a.nest',
    ];
    const expected = checkAttr(dir, paths);
    const read = attributesOf(dir);
    for (const p of paths) expect({ p, a: await read(p) }).toEqual({ p, a: expected.get(p) });
  });
});

describe('line endings of files written back, against git', () => {
  const files: Record<string, string> = {
    'lf.md': 'one\ntwo\n',
    'crlf.md': 'one\r\ntwo\r\n',
    'mixed.txt': 'one\r\ntwo\nthree\n',
    'lone-cr.txt': 'one\rtwo\n',
    'bin.dat': 'one\0two\nthree\n',
    'no-break.txt': 'one',
    'script.sh': 'echo one\necho two\n',
  };
  const attributeSets = [
    '',
    '* text=auto\n',
    '*.md text eol=lf\n*.txt eol=crlf\n*.dat binary\n',
    '* text\n',
    '*.sh eol=lf\n',
    // The old `crlf` attribute (only where `text` is unspecified) and `text=input`.
    '*.md -crlf\n*.txt crlf\n*.sh crlf=input\n*.dat text=input\nmixed.txt text=auto\n',
    '* text=input\n*.md -text crlf\n',
    '*.md text=input eol=crlf\n*.txt text=input eol=lf\n',
  ];
  const configs: { readonly autocrlf: string | null; readonly coreEol: string | null }[] = [
    { autocrlf: 'true', coreEol: null },
    { autocrlf: 'input', coreEol: null },
    { autocrlf: null, coreEol: null },
    { autocrlf: null, coreEol: 'crlf' },
    { autocrlf: null, coreEol: 'lf' },
  ];
  const flags = (c: (typeof configs)[number]) => [
    '-c',
    `core.autocrlf=${c.autocrlf ?? 'false'}`,
    ...(c.coreEol ? ['-c', `core.eol=${c.coreEol}`] : []),
    // git would refuse some conversions with core.safecrlf=true; the default only warns.
    '-c',
    'core.safecrlf=false',
  ];
  const settingsOf = (c: (typeof configs)[number]): EolSettings => ({ autocrlf: c.autocrlf, coreEol: c.coreEol, native: NATIVE });

  /** Files committed as they are, then the attributes (so blobs with CR stay as they were). */
  function source(attrs: string): string {
    const src = initRepo(files);
    if (attrs !== '') {
      writeFiles(src, { '.gitattributes': attrs });
      git(src, ['add', '.gitattributes']);
      git(src, ['commit', '-q', '-m', 'attributes']);
    }
    return src;
  }

  it('checkout: the bytes git writes for every file, setting and attribute set', async () => {
    for (const attrs of attributeSets) {
      const src = source(attrs);
      // Every clone checks out these blobs: read them once per attribute set, not once per clone (#188).
      const blobs = new Map(Object.keys(files).map((p) => [p, gitBytes(src, ['cat-file', 'blob', `HEAD:${p}`])]));
      for (const c of configs) {
        const dir = nodePath.join(tempDir('gelocal-eol-'), 'wt');
        git(src, [...flags(c), 'clone', '-q', src, dir]);
        const read = attributesOf(dir);
        for (const p of Object.keys(files)) {
          const mine = toWorktreeEol(blobs.get(p)!, await read(p), settingsOf(c));
          expect({ attrs, c, p, file: text(mine) }).toEqual({ attrs, c, p, file: text(fileBytes(dir, p)) });
        }
      }
    }
  });

  it('add: the blob git makes of a file saved with LF, CRLF or both', async () => {
    const variants: Record<string, string> = { lf: 'one\ntwo\n', crlf: 'one\r\ntwo\r\n', mixed: 'one\r\ntwo\n', bin: 'one\0\r\ntwo\r\n', cr: 'one\rtwo\r\n' };
    // The saved files, written once; git hashes all of them as if at one path in one call (#188: one call per file
    // made this test run 1,400 git processes).
    const saved = tempDir('gelocal-add-');
    writeFiles(saved, variants);
    const names = Object.keys(variants);
    for (const attrs of attributeSets) {
      const dir = source(attrs);
      const read = attributesOf(dir);
      for (const c of configs)
        for (const p of Object.keys(files)) {
          const expected = git(dir, [...flags(c), 'hash-object', `--path=${p}`, '--', ...names.map((name) => nodePath.join(saved, name))]).split('\n');
          for (const [i, name] of names.entries()) {
            const { oid } = await iso.hashBlob({ object: fromWorktreeEol(fileBytes(saved, name), await read(p), settingsOf(c)) });
            expect({ attrs, c, p, name, oid }).toEqual({ attrs, c, p, name, oid: expected[i] });
          }
        }
    }
  });

  it('files git runs through a filter, a working-tree encoding or ident are told apart', async () => {
    const gitattributes = [
      '*.bin filter=lfs diff=lfs merge=lfs -text',
      'secret/** filter=git-crypt diff=git-crypt',
      '*.utf16 text working-tree-encoding=UTF-16LE',
      '*.utf8 working-tree-encoding=UTF-8',
      '*.c ident',
      'plain.c -ident',
      'no.bin -filter',
    ].join('\n');
    const read = createAttributeReader(async (p) => (p === '.gitattributes' ? gitattributes : null));
    const paths = ['a.bin', 'secret/key.md', 'x.utf16', 'x.utf8', 'main.c', 'plain.c', 'no.bin', 'README.md'];
    expect(await Promise.all(paths.map(async (p) => needsFilter(await read(p))))).toEqual(['lfs', 'filter', 'encoding', null, 'ident', null, null, null]);
  });

  it('a Git LFS pointer names the large file by its SHA-256 and size', async () => {
    const big = new TextEncoder().encode('not really large\n');
    const sha = createHash('sha256').update(big).digest('hex');
    const pointer = (oid: string, size: number) => new TextEncoder().encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`);
    expect(await lfsPointerMatches(pointer(sha, big.length), big)).toBe(true);
    expect(await lfsPointerMatches(pointer(sha, big.length + 1), big)).toBe(false);
    expect(await lfsPointerMatches(pointer('0'.repeat(64), big.length), big)).toBe(false);
    expect(await lfsPointerMatches(big, big)).toBe(false);
  });
});

describe('writing in a folder desktop git checked out', () => {
  /** A writer as the web app's repo worker makes it for a local folder (apps/web `localGitWrite`). */
  async function localWriter(dir: string, o: { autocrlf?: string | null; guarded?: string[]; refuse?: string } = {}): Promise<WebRepoWriter> {
    const plain = createIsoGitFs(await createTestFileSystem(dir));
    const insp = await inspectLocalRepository(plain, { maxPackBytes: 1e9 });
    const eol: EolSettings = { autocrlf: insp.autocrlf ?? o.autocrlf ?? null, coreEol: insp.coreEol, native: NATIVE };
    const read = attributesOf(dir);
    const fs = createLocalIsoGitFs(plain, {
      autocrlf: () => o.autocrlf ?? null,
      guard: {
        beforeWrite: async (path) => {
          o.guarded?.push(path);
          if (path === o.refuse) throw new Error(`refused ${path}`);
        },
      },
    });
    return createWebRepoWriter({
      fs,
      include: () => true,
      status: () => webStatus({ fs: createLocalIsoGitFs(plain, { autocrlf: () => o.autocrlf ?? null, readOnly: true }), dir: '/', execBit: false }),
      identity: async () => ({ name: 'Maria Example', email: 'maria@example.com' }),
      maxPackBytes: 1e9,
      worktreeFilters: {
        toWorktree: async (p, blob, at) =>
          toWorktreeEol(
            blob,
            await createAttributeReader(async (f) => (f.startsWith('.git/') ? null : await at(f as RelPath)) ?? (await read.file(f)))(p),
            eol,
          ),
        fromWorktree: async (p, file, fo) => fromWorktreeEol(file, await read(p), eol, fo),
      },
    });
  }

  const pages = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`docs/page-${i}.md`, `# Page ${i}\n\nText.\n`]));
  const crlfStatus = (dir: string) => git(dir, ['-c', 'core.autocrlf=true', 'status', '--porcelain']);

  /** A repository committed with LF, cloned the way Git for Windows clones it (autocrlf from the system config). */
  function windowsCheckout(src: string): string {
    const dir = nodePath.join(tempDir('gelocal-w-'), 'wt');
    git(src, ['-c', 'core.autocrlf=true', 'clone', '-q', src, dir]);
    return dir;
  }

  it('a commit of an edit saved with CRLF is the commit git makes, and git sees a clean folder afterwards', async () => {
    const dir = windowsCheckout(initRepo(pages(6)));
    const configBefore = readFileSync(nodePath.join(dir, '.git', 'config'), 'utf8');
    writeFiles(dir, { 'docs/page-3.md': '# Page 3\r\n\r\nEdited in the browser.\r\n', 'docs/new.md': '# New\n' });
    const w = await localWriter(dir, { autocrlf: 'true' });
    await w.stage(['docs/page-3.md', 'docs/new.md'] as RelPath[]);
    expect(crlfStatus(dir).split('\n').sort()).toEqual(['A  docs/new.md', 'M  docs/page-3.md']);
    const result = await w.commit({ message: 'Edit page 3' });
    expect(crlfStatus(dir)).toBe('');
    expect(text(gitBytes(dir, ['cat-file', 'blob', 'HEAD:docs/page-3.md']))).toBe('# Page 3\n\nEdited in the browser.\n');
    expect(git(dir, ['log', '-1', '--format=%H %an <%ae> %s'])).toBe(`${result.oid} Maria Example <maria@example.com> Edit page 3`);
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('2');
    git(dir, ['fsck', '--no-progress', '--strict']);
    // The line-ending setting added for the browser never reaches the folder.
    expect(readFileSync(nodePath.join(dir, '.git', 'config'), 'utf8')).toBe(configBefore);
  });

  it('discard and switching branches write the line endings git writes, and git sees no change', async () => {
    const src = initRepo(pages(4));
    git(src, ['checkout', '-q', '-b', 'feature']);
    writeFiles(src, { 'docs/page-1.md': '# Page 1\n\nOn the feature branch.\n', 'docs/feature.md': '# Feature\n' });
    git(src, ['add', '-A']);
    git(src, ['commit', '-q', '-m', 'feature']);
    git(src, ['checkout', '-q', 'main']);
    const dir = windowsCheckout(src);
    git(dir, ['branch', '-q', 'feature', 'origin/feature']);
    const reference = windowsCheckout(src);
    git(reference, ['-c', 'core.autocrlf=true', 'checkout', '-q', 'feature']);
    const w = await localWriter(dir, { autocrlf: 'true' });

    writeFiles(dir, { 'docs/page-2.md': '# Page 2\r\n\r\nAn edit to throw away.\r\n' });
    await w.discard(['docs/page-2.md'] as RelPath[]);
    expect(text(fileBytes(dir, 'docs/page-2.md'))).toBe('# Page 2\r\n\r\nText.\r\n');
    expect(crlfStatus(dir)).toBe('');

    // An uncommitted CRLF edit elsewhere is no change in the way (it differs from the index only as git reads it).
    await w.checkout('feature', { localChanges: 'fail' });
    expect(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature');
    for (const p of ['docs/page-1.md', 'docs/feature.md', 'docs/page-0.md'])
      expect({ p, file: text(fileBytes(dir, p)) }).toEqual({ p, file: text(fileBytes(reference, p)) });
    expect(crlfStatus(dir)).toBe('');
  });

  it('staging follows .gitattributes as `git add` does, CRs already in the index included', async () => {
    const src = initRepo({ 'kept-crlf.txt': 'one\r\ntwo\r\n', 'docs/a.md': '# A\n' });
    writeFiles(src, {
      '.gitattributes': '* text=auto\n*.csv -text\n*.md text eol=crlf\nlegacy.txt -crlf\ninput.txt text=input\n',
      'data.csv': 'a,b\n',
      'legacy.txt': 'x\n',
      'input.txt': 'x\n',
    });
    git(src, ['add', '-A']);
    git(src, ['commit', '-q', '-m', 'attributes']);
    const dir = windowsCheckout(src);
    const edits = {
      'kept-crlf.txt': 'one\r\ntwo\r\nthree\r\n',
      'docs/a.md': '# A\r\n\r\nEdited.\r\n',
      'docs/new.md': '# New\r\n',
      'data.csv': 'a,b\r\n1,2\r\n',
      'legacy.txt': 'x\r\ny\r\n',
      'input.txt': 'x\r\ny\r\n',
      'new.txt': 'new\r\n',
    };
    writeFiles(dir, edits);
    // The same edits staged by git itself, in a copy of the folder.
    const reference = nodePath.join(tempDir('gelocal-ref-'), 'wt');
    cpSync(dir, reference, { recursive: true });
    git(reference, ['-c', 'core.autocrlf=true', '-c', 'core.safecrlf=false', 'add', '--', ...Object.keys(edits)]);
    const w = await localWriter(dir, { autocrlf: 'true' });
    await w.stage(Object.keys(edits) as RelPath[]);
    expect(git(dir, ['ls-files', '-s'])).toBe(git(reference, ['ls-files', '-s']));
    expect(crlfStatus(dir)).toBe(crlfStatus(reference));
  });

  it('a new file the ignore rules match is not staged', async () => {
    const dir = initRepo({ '.gitignore': '*.log\n', 'a.md': '# A\n' });
    writeFiles(dir, { 'debug.log': 'x\n', 'b.md': '# B\n' });
    const w = await localWriter(dir);
    await w.stage(['debug.log', 'b.md'] as RelPath[]);
    expect(git(dir, ['ls-files'])).toBe(['.gitignore', 'a.md', 'b.md'].join('\n'));
  });

  it("switching to a branch that changes .gitattributes writes files with that branch's line endings, as git does", async () => {
    const src = initRepo({ 'notes/a.txt': 'one\ntwo\n', 'docs/a.md': '# A\n' });
    git(src, ['checkout', '-q', '-b', 'crlf-notes']);
    writeFiles(src, { '.gitattributes': '*.txt eol=crlf\n', 'notes/a.txt': 'one\ntwo\nthree\n', 'notes/b.txt': 'b\n' });
    git(src, ['add', '-A']);
    git(src, ['commit', '-q', '-m', 'crlf notes']);
    git(src, ['checkout', '-q', 'main']);
    const dir = nodePath.join(tempDir('gelocal-attr-'), 'wt');
    git(src, ['clone', '-q', src, dir]);
    git(dir, ['branch', '-q', 'crlf-notes', 'origin/crlf-notes']);
    const reference = nodePath.join(tempDir('gelocal-attr-'), 'wt');
    git(src, ['clone', '-q', '-b', 'crlf-notes', src, reference]);
    const w = await localWriter(dir);
    await w.checkout('crlf-notes', { localChanges: 'fail' });
    for (const p of ['notes/a.txt', 'notes/b.txt', '.gitattributes'])
      expect({ p, file: text(fileBytes(dir, p)) }).toEqual({ p, file: text(fileBytes(reference, p)) });
    expect(text(fileBytes(dir, 'notes/b.txt'))).toBe('b\r\n');
    expect(git(dir, ['status', '--porcelain'])).toBe('');
  });

  it('deleting a branch writes the config back without the setting added for the browser', async () => {
    const dir = windowsCheckout(initRepo(pages(2)));
    git(dir, ['branch', '-q', 'old']);
    git(dir, ['config', 'branch.old.remote', 'origin']);
    git(dir, ['config', 'branch.old.merge', 'refs/heads/old']);
    const w = await localWriter(dir, { autocrlf: 'true' });
    await w.deleteBranch('old', { force: true });
    expect(git(dir, ['branch', '--list', 'old'])).toBe('');
    const config = readFileSync(nodePath.join(dir, '.git', 'config'), 'utf8');
    expect(config).not.toMatch(/autocrlf/);
    // isomorphic-git leaves the empty `[branch "old"]` header behind, which git reads as nothing.
    expect(gitTry(dir, ['config', '--get-regexp', '^branch\\.old\\.']).stdout).toBe('');
    expect(git(dir, ['config', '--local', 'remote.origin.url'])).not.toBe('');
  });

  it('every write in the git folder passes the guard first; a refused index write changes nothing', async () => {
    const dir = initRepo(pages(2));
    const guarded: string[] = [];
    writeFiles(dir, { 'docs/page-0.md': '# Page 0, edited\n' });
    const w = await localWriter(dir, { guarded });
    await w.stage(['docs/page-0.md'] as RelPath[]);
    await w.commit({ message: 'Edit' });
    expect(guarded).toContain('/.git/index');
    expect(guarded).toContain('/.git/refs/heads/main');
    expect(guarded.some((p) => p.startsWith('/.git/objects/'))).toBe(true);

    writeFiles(dir, { 'docs/page-1.md': '# Page 1, edited\n' });
    const before = gitBytes(dir, ['ls-files', '-s']);
    const refusing = await localWriter(dir, { refuse: '/.git/index' });
    await expect(refusing.stage(['docs/page-1.md'] as RelPath[])).rejects.toThrow(/refused/);
    expect(gitBytes(dir, ['ls-files', '-s'])).toEqual(before);
    expect(git(dir, ['status', '--porcelain'])).toBe(' M docs/page-1.md');
  });
});

describe('what keeps git in the browser read-only in a local folder', () => {
  const blockerOf = async (dir: string) =>
    localGitWriteBlocker(await inspectLocalRepository(createIsoGitFs(await createTestFileSystem(dir)), { maxPackBytes: 1e9 }));

  it('nothing in a plain repository; an index of version 4 and a sparse checkout make git read-only', async () => {
    expect(await blockerOf(initRepo({ 'docs/a.md': '# A\n' }))).toBeNull();
    const v4 = initRepo({ 'docs/a.md': '# A\n' });
    git(v4, ['update-index', '--index-version', '4']);
    expect(await blockerOf(v4)).toMatchObject({ code: 'READ_ONLY', details: { reason: 'local-git-read-only', problem: 'index-version' } });
    const sparse = initRepo({ 'docs/a.md': '# A\n', 'src/b.ts': 'b\n' });
    git(sparse, ['sparse-checkout', 'set', 'docs']);
    expect(await blockerOf(sparse)).toMatchObject({ code: 'READ_ONLY', details: { problem: 'sparse-checkout' } });
  });

  it('a file marked skip-worktree, in an index of version 3 or 4 (review of the round 3 fixes)', async () => {
    // git neither shows nor commits such a file's changes and refuses to overwrite them; the browser's git writes every
    // file, and a switch replaced the changed file without a word.
    for (const version of ['3', '4']) {
      const dir = initRepo({ 'docs/a.md': '# A\n', 'docs/settings.md': 'shared\n' });
      expect((await inspectLocalRepository(createIsoGitFs(await createTestFileSystem(dir)), { maxPackBytes: 1e9 })).skipWorktree).toBe(false);
      git(dir, ['update-index', '--skip-worktree', 'docs/settings.md']);
      git(dir, ['update-index', '--index-version', version]);
      // An index of version 4 is named first; both keep git read-only.
      expect(await blockerOf(dir)).toMatchObject({
        code: 'READ_ONLY',
        details: { reason: 'local-git-read-only', problem: version === '4' ? 'index-version' : 'skip-worktree' },
      });
      expect((await inspectLocalRepository(createIsoGitFs(await createTestFileSystem(dir)), { maxPackBytes: 1e9 })).skipWorktree).toBe(true);
      git(dir, ['update-index', '--no-skip-worktree', 'docs/settings.md']);
      expect((await inspectLocalRepository(createIsoGitFs(await createTestFileSystem(dir)), { maxPackBytes: 1e9 })).skipWorktree).toBe(false);
    }
  });

  it('a file marked assume-unchanged, in an index of version 2, 3 or 4 (P4 of the review of the follow-up commits)', async () => {
    // The other mark for a file changed on this computer only: git does not look at the file, so it neither shows nor
    // commits its changes. The browser's git showed and staged them, and its next write of the index took the mark off.
    const inspect = async (dir: string) => inspectLocalRepository(createIsoGitFs(await createTestFileSystem(dir)), { maxPackBytes: 1e9 });
    for (const version of ['2', '3', '4']) {
      const dir = initRepo({ 'docs/a.md': '# A\n', 'docs/settings.md': 'shared\n' });
      expect(await inspect(dir)).toMatchObject({ assumeUnchanged: false, skipWorktree: false });
      git(dir, ['update-index', '--assume-unchanged', 'docs/settings.md']);
      git(dir, ['update-index', '--index-version', version]);
      writeFiles(dir, { 'docs/settings.md': 'my own settings\n' });
      // git takes the file as unchanged.
      expect(git(dir, ['status', '--porcelain'])).toBe('');
      expect(git(dir, ['ls-files', '-v', 'docs/settings.md'])).toBe('h docs/settings.md');
      // An index of version 4 is named first; both keep git read-only.
      expect(await blockerOf(dir)).toMatchObject({
        code: 'READ_ONLY',
        details: { reason: 'local-git-read-only', problem: version === '4' ? 'index-version' : 'assume-unchanged' },
      });
      expect(await inspect(dir)).toMatchObject({ assumeUnchanged: true, skipWorktree: false });
      git(dir, ['update-index', '--no-assume-unchanged', 'docs/settings.md']);
      expect(await inspect(dir)).toMatchObject({ assumeUnchanged: false, skipWorktree: false });
    }
    // The message names the mark that is there; with both, the one that hides more.
    const dir = initRepo({ 'docs/a.md': '# A\n', 'docs/settings.md': 'shared\n' });
    git(dir, ['update-index', '--assume-unchanged', 'docs/settings.md']);
    expect((await blockerOf(dir))?.message).toContain('(assume-unchanged)');
    git(dir, ['update-index', '--skip-worktree', 'docs/a.md']);
    expect(await inspect(dir)).toMatchObject({ assumeUnchanged: true, skipWorktree: true });
    expect((await blockerOf(dir))?.message).toContain('(skip-worktree)');
  });

  it('a merge another git program left unfinished', async () => {
    const dir = initRepo({ 'docs/a.md': '# A\n' });
    git(dir, ['checkout', '-q', '-b', 'other']);
    writeFiles(dir, { 'docs/a.md': '# A, other\n' });
    git(dir, ['commit', '-q', '-am', 'other']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'docs/a.md': '# A, main\n' });
    git(dir, ['commit', '-q', '-am', 'main']);
    expect(gitTry(dir, ['merge', 'other']).status).not.toBe(0);
    expect(await blockerOf(dir)).toMatchObject({ code: 'OPERATION_IN_PROGRESS', details: { reason: 'local-operation', operation: 'merge' } });
  });

  it('what the browser cannot read stays closed (UNSUPPORTED)', async () => {
    const dir = initRepo({ 'docs/a.md': '# A\n' });
    git(dir, ['update-index', '--split-index']);
    expect(await blockerOf(dir)).toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'local-folder', problem: 'split-index' } });
  });
});
