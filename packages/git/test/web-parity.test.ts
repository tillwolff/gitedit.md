/**
 * Web git parity spike (D-12, IMPLEMENTATION 3.7): isomorphic-git, through the platform FileSystem port
 * (`createIsoGitFs`, the same adapter the web engine opens on OPFS), against the desktop CLI engine on the same
 * tools/fixture-repo repositories. The network is a plain in-process HTTP transport (`git http-backend`, no relay).
 *
 * Tests named "gap:" pin down where isomorphic-git differs from git today, so that a fix in the web engine (or in
 * isomorphic-git) shows up as a failing test to update. The findings are summarised in packages/git/web-git-parity.md.
 */
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import * as iso from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CliRepo, StatusEntry } from '../src/index';
import { parseStatusV2 } from '../src/cli/parsers';
import { createIsoGitFs, type IsoGitFs } from '../src/web/fs';
import { readIndexEntries } from '../src/web/index-file';
import { restoreIndexModes, webStage } from '../src/web/stage';
import { webStatus } from '../src/web/status';
import { createHttpBackend } from './helpers/http-backend';
import { cleanupTempDirs, createTestFileSystem, git, gitTry, isolatedGitEnv, isWindows, openRepo, tempDir, writeFiles } from './helpers/node';

interface Manifest {
  layout: { repo: string; remote: string };
}

const fixtureModule = pathToFileURL(nodePath.resolve(__dirname, '../../../tools/fixture-repo/create.mjs')).href;

async function fixture(state: 'changes' | 'clean' | 'merge-ready' | 'merging', o: { allStatuses?: boolean } = {}): Promise<Manifest> {
  isolatedGitEnv();
  const mod = (await import(/* @vite-ignore */ fixtureModule)) as { createFixture(dest: string, o: object): Promise<Manifest> };
  return mod.createFixture(nodePath.join(tempDir('gefx-'), 'f'), { state, force: true, quiet: true, ...o });
}

// Every test, also one run alone with -t, uses the isolated git config (no signing, autocrlf, hooks of the developer).
beforeAll(() => {
  isolatedGitEnv();
});

const repos: CliRepo[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

async function cli(dir: string): Promise<CliRepo> {
  const { repo } = await openRepo(dir);
  repos.push(repo);
  return repo;
}

async function isoFs(dir: string): Promise<IsoGitFs> {
  return createIsoGitFs(await createTestFileSystem(dir));
}

/** The fields both engines must agree on, in git's order. */
function norm(entries: readonly StatusEntry[]) {
  return entries.map((e) => ({
    path: e.path,
    kind: e.kind,
    index: e.index,
    worktree: e.worktree,
    ...(e.origPath ? { origPath: e.origPath } : {}),
    ...(e.score !== undefined ? { score: e.score } : {}),
    ...(e.conflict ? { conflict: e.conflict } : {}),
    ...(e.kind === 'tracked' ? { headOid: e.headOid, indexOid: e.indexOid } : {}),
  }));
}

async function bothStatuses(dir: string) {
  const expected = norm(await (await cli(dir)).status());
  const actual = norm(await webStatus({ fs: await isoFs(dir), dir: '/', execBit: false }));
  return { expected, actual };
}

const author = { name: 'Maria Keller', email: 'maria.keller@acme.example', timestamp: 1_790_000_000, timezoneOffset: -120 };
const gitDateEnv = {
  GIT_AUTHOR_NAME: author.name,
  GIT_AUTHOR_EMAIL: author.email,
  GIT_AUTHOR_DATE: '1790000000 +0200',
  GIT_COMMITTER_NAME: author.name,
  GIT_COMMITTER_EMAIL: author.email,
  GIT_COMMITTER_DATE: '1790000000 +0200',
};

describe('status', () => {
  it('matches git on the Changes board fixture (staged, unstaged, untracked, ignored folder)', async () => {
    const m = await fixture('changes');
    const { expected, actual } = await bothStatuses(m.layout.repo);
    expect(expected.length).toBeGreaterThan(3);
    expect(actual).toEqual(expected);
  });

  it('matches git with M, A, D and a staged rename (--all-statuses)', async () => {
    const m = await fixture('changes', { allStatuses: true });
    const { expected, actual } = await bothStatuses(m.layout.repo);
    expect(expected.some((e) => e.index === 'renamed')).toBe(true);
    expect(actual).toEqual(expected);
  });

  it('matches git on every index/worktree combination', async () => {
    const dir = tempDir('gestatus-');
    git(dir, ['init', '-q', '-b', 'main']);
    const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} line ${i} of the page about deploys`).join('\n') + '\n';
    writeFiles(dir, {
      '.gitignore': 'build/\n*.log\n',
      'a.md': lines(20, 'a'),
      'b.md': lines(20, 'b'),
      'c.md': lines(20, 'c'),
      'd.md': lines(20, 'd'),
      'e.md': lines(20, 'e'),
      'f.md': lines(20, 'f'),
      'move/old.md': lines(30, 'm'),
      'move/exact.md': lines(30, 'x'),
    });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    // staged and unstaged edits
    writeFiles(dir, { 'a.md': lines(21, 'a') });
    git(dir, ['add', 'a.md']);
    writeFiles(dir, { 'a.md': lines(22, 'a') });
    // staged edit, worktree back to HEAD
    writeFiles(dir, { 'b.md': lines(21, 'b') });
    git(dir, ['add', 'b.md']);
    writeFiles(dir, { 'b.md': lines(20, 'b') });
    // deleted from the index, still on disk
    git(dir, ['rm', '-q', '--cached', 'c.md']);
    // deleted on disk only
    rmSync(nodePath.join(dir, 'd.md'));
    // staged deletion
    git(dir, ['rm', '-q', 'e.md']);
    // added, then edited
    writeFiles(dir, { 'new.md': 'new page\n' });
    git(dir, ['add', 'new.md']);
    writeFiles(dir, { 'new.md': 'new page, edited\n' });
    // added, then deleted from disk
    writeFiles(dir, { 'gone.md': 'gone\n' });
    git(dir, ['add', 'gone.md']);
    rmSync(nodePath.join(dir, 'gone.md'));
    // renames: an edited one and an exact one, staged
    git(dir, ['mv', 'move/old.md', 'move/new-name.md']);
    writeFiles(dir, { 'move/new-name.md': lines(30, 'm').replace('m line 3 ', 'm line three ') });
    git(dir, ['add', 'move/new-name.md']);
    git(dir, ['mv', 'move/exact.md', 'exact.md']);
    // untracked and ignored
    writeFiles(dir, { 'notes/idea.md': 'idea\n', 'build/out.md': 'x\n', 'debug.log': 'x\n', 'f.md': lines(20, 'f') });
    const { expected, actual } = await bothStatuses(dir);
    expect(expected.filter((e) => e.index === 'renamed')).toHaveLength(2);
    expect(actual).toEqual(expected);
  });

  it('lists every file as added on an unborn branch', async () => {
    const dir = tempDir('gestatus-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'a.md': 'a\n', 'b/c.md': 'c\n' });
    git(dir, ['add', 'a.md']);
    const { expected, actual } = await bothStatuses(dir);
    expect(actual).toEqual(expected);
  });

  it('lists conflicted files as unmerged during a merge (the index stages isomorphic-git does not expose)', async () => {
    const m = await fixture('merging');
    const { expected, actual } = await bothStatuses(m.layout.repo);
    expect(expected.filter((e) => e.kind === 'unmerged').length).toBe(2);
    expect(actual).toEqual(expected);
  });

  it('names every kind of conflict as git does (UU, AA, DU, UD)', async () => {
    const dir = tempDir('geconflict-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'both.md': 'base\n', 'del-ours.md': 'base\n', 'del-theirs.md': 'base\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'base']);
    git(dir, ['switch', '-q', '-c', 'other']);
    writeFiles(dir, { 'both.md': 'theirs\n', 'del-ours.md': 'theirs\n', 'added.md': 'theirs\n' });
    git(dir, ['rm', '-q', 'del-theirs.md']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'other']);
    git(dir, ['switch', '-q', 'main']);
    writeFiles(dir, { 'both.md': 'ours\n', 'del-theirs.md': 'ours\n', 'added.md': 'ours\n' });
    git(dir, ['rm', '-q', 'del-ours.md']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'main']);
    expect(gitTry(dir, ['merge', 'other']).status).toBe(1);
    const { expected, actual } = await bothStatuses(dir);
    expect(expected.map((e) => e.conflict)).toEqual(['both-added', 'both-modified', 'deleted-by-us', 'deleted-by-them']);
    expect(actual).toEqual(expected);
  });

  it('matches git for intent-to-add files, sparse-checkout (skip-worktree) entries and nested repositories', async () => {
    const dir = tempDir('gestatus-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'a.md': 'a\n', 'again.md': 'again\n', 'outside/b.md': 'b\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, { 'later.md': 'later\n', 'later-gone.md': 'x\n' });
    git(dir, ['add', '-N', 'later.md', 'later-gone.md']);
    rmSync(nodePath.join(dir, 'later-gone.md'));
    git(dir, ['rm', '-q', '--cached', 'again.md']);
    git(dir, ['add', '-N', 'again.md']);
    git(dir, ['update-index', '--skip-worktree', 'outside/b.md']);
    rmSync(nodePath.join(dir, 'outside/b.md'));
    writeFiles(dir, { 'vendor/lib/x.md': 'x\n', 'fake/.git/config': '', 'fake/y.md': 'y\n' });
    git(nodePath.join(dir, 'vendor', 'lib'), ['init', '-q', '-b', 'main']);
    const { expected, actual } = await bothStatuses(dir);
    expect(expected.map((e) => `${e.index} ${e.worktree} ${e.path}`)).toEqual([
      'deleted added again.md',
      'unmodified deleted later-gone.md',
      'unmodified added later.md',
      'unmodified added fake/y.md', // a .git folder without HEAD is no repository; git never lists .git paths
      'unmodified added vendor/lib',
    ]);
    expect(actual).toEqual(expected);
    const web = await webStatus({ fs: await isoFs(dir), dir: '/' });
    expect(web.find((e) => e.path === 'vendor/lib')?.nestedRepository).toBe(true);
  });

  it('lists ignored files and folders as git status --ignored=matching does, and never the .git folder', async () => {
    const dir = tempDir('gestatus-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { '.gitignore': 'build/\n*.log\nignored-repo/\n', 'a.md': 'a\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, { 'build/out.md': 'x\n', 'build/deep/more.md': 'x\n', 'debug.log': 'x\n', 'new.md': 'n\n', 'ignored-repo/z.md': 'z\n' });
    git(nodePath.join(dir, 'ignored-repo'), ['init', '-q', '-b', 'main']);
    // git lists an ignored folder once, with a slash (`! build/`); a RelPath has none.
    const expected = norm(parseStatusV2(git(dir, ['status', '--porcelain=v2', '-z', '-uall', '--ignored=matching'])).entries).map((e) => ({
      ...e,
      path: e.path.replace(/\/$/, ''),
    }));
    const actual = norm(await webStatus({ fs: await isoFs(dir), dir: '/', ignored: true }));
    expect(expected.filter((e) => e.kind === 'ignored').length).toBeGreaterThan(1);
    expect(actual).toEqual(expected);
  });

  it('lists a file taken out of the index that an ignore rule matches as a staged deletion only, as git does (P7)', async () => {
    const dir = tempDir('gestatus-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'a.log': 'one\n', 'b.md': 'b\n', 'sub/c.log': 'c\n', 'kept.txt': 'k\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    // How one stops tracking a file: an ignore rule, and the file out of the index. `kept.txt` has no rule.
    writeFiles(dir, { '.gitignore': '*.log\n', 'new.log': 'n\n' });
    git(dir, ['rm', '-q', '--cached', 'a.log', 'sub/c.log', 'kept.txt']);
    const { expected, actual } = await bothStatuses(dir);
    expect(actual).toEqual(expected);
    expect(actual.map((e) => [e.path, e.kind, e.index, e.worktree])).toEqual([
      ['a.log', 'tracked', 'deleted', 'unmodified'],
      ['kept.txt', 'tracked', 'deleted', 'unmodified'],
      ['sub/c.log', 'tracked', 'deleted', 'unmodified'],
      ['.gitignore', 'untracked', 'unmodified', 'added'],
      ['kept.txt', 'untracked', 'unmodified', 'added'],
    ]);

    // With the ignored files asked for, git lists such a file twice: as the deletion and as ignored.
    const withIgnored = norm(parseStatusV2(git(dir, ['status', '--porcelain=v2', '-z', '-uall', '--ignored=matching'])).entries);
    expect(norm(await webStatus({ fs: await isoFs(dir), dir: '/', ignored: true }))).toEqual(withIgnored);
    expect(withIgnored.filter((e) => e.kind === 'ignored').map((e) => e.path)).toEqual(['a.log', 'new.log', 'sub/c.log']);
  });

  it('never rewrites the index, so an executable file stays executable (core.fileMode=false)', async () => {
    const dir = tempDir('geexec-');
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'core.fileMode', 'false']);
    writeFiles(dir, { 'deploy.sh': '#!/bin/sh\necho hi\n' });
    git(dir, ['add', '--chmod=+x', 'deploy.sh']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, { 'deploy.sh': '#!/bin/sh\necho hi\n' }); // new mtime, same content
    const fs = await isoFs(dir);
    const before = readFileSync(nodePath.join(dir, '.git', 'index'));
    expect(await webStatus({ fs, dir: '/' })).toEqual([]);
    expect(await webStatus({ fs, dir: '/' })).toEqual([]);
    expect(readFileSync(nodePath.join(dir, '.git', 'index'))).toEqual(before);
    expect(git(dir, ['ls-files', '-s', 'deploy.sh']).slice(0, 6)).toBe('100755');
  });

  it('gap: isomorphic-git cannot read index version 4 (feature.manyFiles), though our index reader can', async () => {
    const dir = tempDir('geindex4-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'docs/a.md': 'a\n', 'docs/b c.md': 'b\n', 'docs/café.md': 'c\n' });
    git(dir, ['add', '-A']);
    git(dir, ['update-index', '--index-version', '4']);
    const entries = readIndexEntries(new Uint8Array(readFileSync(nodePath.join(dir, '.git', 'index'))));
    expect(entries.map((e) => `${e.mode} ${e.oid} ${e.stage}\t${e.path}`).join('\n')).toBe(git(dir, ['-c', 'core.quotePath=false', 'ls-files', '-s']));
    await expect(webStatus({ fs: await isoFs(dir), dir: '/' })).rejects.toThrow(/internal error/);
  });

  it('gap: .gitattributes line endings are not applied (CRLF in the worktree of an LF file shows as modified)', async () => {
    const dir = tempDir('gestatus-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { '.gitattributes': '* text=auto\n', 'page.md': 'one\ntwo\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, { 'page.md': 'one\r\ntwo\r\n' });
    git(dir, ['add', '--renormalize', '.']); // git: nothing to stage, the clean filter turns CRLF into LF
    const { expected, actual } = await bothStatuses(dir);
    expect(expected).toEqual([]);
    expect(actual.map((e) => `${e.path} ${e.worktree}`)).toEqual(['page.md modified']);
  });
});

describe('clone, commit, push over smart HTTP (in-process git http-backend)', () => {
  it('clones the fixture remote into the same refs and files as git, and git sees a clean, valid repository', async () => {
    const m = await fixture('clean');
    const env = isolatedGitEnv();
    const http = createHttpBackend(nodePath.resolve(m.layout.remote, '../..'), env);
    const dir = tempDir('geiso-');
    const fs = await isoFs(dir);
    await iso.clone({ fs, http, dir: '/', url: http.url('acme/platform.git'), ref: 'docs/deploy-guide' });
    expect(http.stats.log).toEqual(['GET refs?service=git-upload-pack', 'POST git-upload-pack']);
    expect(git(dir, ['status', '--porcelain=v2', '-uall'])).toBe('');
    expect(git(dir, ['fsck', '--strict', '--no-progress'])).toBe('');
    expect(git(dir, ['rev-parse', 'HEAD^{tree}'])).toBe(git(m.layout.repo, ['rev-parse', 'origin/docs/deploy-guide^{tree}']));
    const refs = (d: string, pattern: string) =>
      git(d, ['for-each-ref', '--format=%(refname:lstrip=3) %(objectname)', pattern])
        .split('\n')
        .filter((l) => !l.startsWith('HEAD '));
    expect(refs(dir, 'refs/remotes/origin')).toEqual(refs(m.layout.repo, 'refs/remotes/origin'));
  });

  it('writes the same commit as git for the same change, author and time', async () => {
    const m = await fixture('clean');
    const env = isolatedGitEnv();
    const http = createHttpBackend(nodePath.resolve(m.layout.remote, '../..'), env);
    const dir = tempDir('geiso-');
    const fs = await isoFs(dir);
    await iso.clone({ fs, http, dir: '/', url: http.url('acme/platform.git'), ref: 'docs/deploy-guide' });
    const ref = tempDir('gecli-');
    git(ref, ['clone', '-q', '-b', 'docs/deploy-guide', m.layout.remote, '.']);
    const change = { 'docs/guides/deploy.md': 'replaced\n', 'docs/guides/brand-new.md': '# New\n\nA page.\n' };
    for (const d of [dir, ref]) writeFiles(d, change);
    git(ref, ['add', '-A']);
    git(ref, ['commit', '-q', '-m', 'docs: edit the deploy guide\n\nWith a body.'], { env: gitDateEnv });
    for (const p of Object.keys(change)) await iso.add({ fs, dir: '/', filepath: p });
    const oid = await iso.commit({ fs, dir: '/', message: 'docs: edit the deploy guide\n\nWith a body.\n', author, committer: author });
    expect(oid).toBe(git(ref, ['rev-parse', 'HEAD']));
  });

  it('pushes a commit that git accepts (fsck) and sees on the branch', async () => {
    const m = await fixture('clean');
    const env = isolatedGitEnv();
    const http = createHttpBackend(nodePath.resolve(m.layout.remote, '../..'), env);
    const dir = tempDir('geiso-');
    const fs = await isoFs(dir);
    await iso.clone({ fs, http, dir: '/', url: http.url('acme/platform.git'), ref: 'docs/deploy-guide' });
    writeFiles(dir, { 'docs/guides/deploy.md': 'pushed from the browser engine\n' });
    await iso.add({ fs, dir: '/', filepath: 'docs/guides/deploy.md' });
    const oid = await iso.commit({ fs, dir: '/', message: 'docs: from the web\n', author, committer: author });
    http.stats.log.length = 0;
    const r = await iso.push({ fs, http, dir: '/', remote: 'origin', ref: 'docs/deploy-guide' });
    expect(r.ok).toBe(true);
    expect(http.stats.log).toEqual(['GET refs?service=git-receive-pack', 'POST git-receive-pack']);
    expect(git(m.layout.remote, ['rev-parse', 'refs/heads/docs/deploy-guide'])).toBe(oid);
    expect(git(m.layout.remote, ['fsck', '--strict', '--no-progress'])).toBe('');
  });

  it('keeps the executable bit of a re-staged script although the file system has none (webStage)', async () => {
    const dir = tempDir('geexec-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'deploy.sh': '#!/bin/sh\necho hi\n', 'gone.md': 'x\n' });
    if (!isWindows) chmodSync(nodePath.join(dir, 'deploy.sh'), 0o755);
    git(dir, ['add', '--chmod=+x', 'deploy.sh']);
    git(dir, ['add', 'gone.md']);
    git(dir, ['commit', '-q', '-m', 'init']);
    writeFiles(dir, { 'deploy.sh': '#!/bin/sh\necho hello\n', 'new.md': 'new\n' });
    rmSync(nodePath.join(dir, 'gone.md'));
    const fs = await isoFs(dir);
    // isomorphic-git's own add drops the bit:
    await iso.add({ fs, dir: '/', filepath: 'deploy.sh' });
    expect(git(dir, ['ls-files', '-s', 'deploy.sh']).slice(0, 6)).toBe('100644');
    git(dir, ['reset', '-q']);
    await webStage({ fs, dir: '/', paths: ['deploy.sh', 'new.md', 'gone.md'] });
    expect(git(dir, ['ls-files', '-s', 'deploy.sh']).slice(0, 6)).toBe('100755');
    expect(git(dir, ['status', '--porcelain'])).toBe(['M  deploy.sh', 'D  gone.md', 'A  new.md'].join('\n'));
    // A status afterwards keeps it (isomorphic-git's index refresh would record 100644 again).
    await webStatus({ fs, dir: '/' });
    await webStatus({ fs, dir: '/' });
    expect(git(dir, ['ls-files', '-s', 'deploy.sh']).slice(0, 6)).toBe('100755');
  });

  it('stages an executable file with core.autocrlf=true: the index names the blob isomorphic-git stored', async () => {
    const dir = tempDir('geexec-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'deploy.sh': '#!/bin/sh\necho hi\n' });
    git(dir, ['add', '--chmod=+x', 'deploy.sh']);
    git(dir, ['commit', '-q', '-m', 'init']);
    git(dir, ['config', 'core.autocrlf', 'true']);
    writeFiles(dir, { 'deploy.sh': '#!/bin/sh\r\necho hello\r\n' });
    await webStage({ fs: await isoFs(dir), dir: '/', paths: ['deploy.sh'] });
    const [mode, oid] = git(dir, ['ls-files', '-s', 'deploy.sh']).split(' ');
    expect(mode).toBe('100755');
    expect(git(dir, ['cat-file', '-p', oid!])).toBe('#!/bin/sh\necho hello');
  });

  it('refuses to stage a folder (isomorphic-git would drop every file under it from the index)', async () => {
    const dir = tempDir('gestage-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'docs/a.md': 'a\n' });
    git(dir, ['add', '-A']);
    await expect(webStage({ fs: await isoFs(dir), dir: '/', paths: ['docs'] })).rejects.toMatchObject({ code: 'INVALID_PATH' });
    expect(git(dir, ['ls-files'])).toBe('docs/a.md');
  });

  it('keeps symlinks as links in the index after a clone (restoreIndexModes)', async () => {
    const root = tempDir('gelink-');
    const work = nodePath.join(root, 'work');
    git(root, ['init', '-q', '-b', 'main', work]);
    writeFiles(work, { 'docs/guide.md': '# Guide\n' });
    git(work, ['add', '-A']);
    const target = git(work, ['hash-object', '-w', '--stdin'], { input: 'docs/guide.md' });
    git(work, ['update-index', '--add', '--cacheinfo', `120000,${target},link.md`]);
    git(work, ['commit', '-q', '-m', 'link']);
    git(root, ['clone', '-q', '--bare', work, nodePath.join(root, 'srv', 'repo.git')]);
    const http = createHttpBackend(nodePath.join(root, 'srv'), isolatedGitEnv());
    const dir = tempDir('geiso-');
    const fs = await isoFs(dir);
    await iso.clone({ fs, http, dir: '/', url: http.url('repo.git') });
    expect(git(dir, ['ls-files', '-s', 'link.md']).slice(0, 6)).toBe('100644'); // isomorphic-git's own checkout
    await restoreIndexModes({ fs, dir: '/' });
    expect(git(dir, ['ls-files', '-s', 'link.md']).slice(0, 6)).toBe('120000');
    expect(await webStatus({ fs, dir: '/' })).toEqual([]);
  });

  it('restoreIndexModes leaves a file alone that was staged over a symlink', async () => {
    const dir = tempDir('gelink-');
    git(dir, ['init', '-q', '-b', 'main']);
    const target = git(dir, ['hash-object', '-w', '--stdin'], { input: 'a.md' });
    git(dir, ['update-index', '--add', '--cacheinfo', `120000,${target},link.md`]);
    git(dir, ['commit', '-q', '-m', 'link']);
    writeFiles(dir, { 'link.md': '# Now a real page\n' });
    const fs = await isoFs(dir);
    await iso.add({ fs, dir: '/', filepath: 'link.md' });
    await restoreIndexModes({ fs, dir: '/' });
    expect(git(dir, ['ls-files', '-s', 'link.md']).slice(0, 6)).toBe('100644');
  });

  it('keeps the executable bit when a conflict on a script is resolved (ours, as git add)', async () => {
    const dir = tempDir('geexec-');
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'core.fileMode', 'false']);
    writeFiles(dir, { 'run.sh': 'base\n' });
    git(dir, ['add', '--chmod=+x', 'run.sh']);
    git(dir, ['commit', '-q', '-m', 'base']);
    git(dir, ['switch', '-q', '-c', 'other']);
    writeFiles(dir, { 'run.sh': 'theirs\n' });
    git(dir, ['commit', '-q', '-am', 'theirs']);
    git(dir, ['switch', '-q', 'main']);
    writeFiles(dir, { 'run.sh': 'ours\n' });
    git(dir, ['commit', '-q', '-am', 'ours']);
    expect(gitTry(dir, ['merge', 'other']).status).toBe(1);
    writeFiles(dir, { 'run.sh': 'resolved\n' });
    await webStage({ fs: await isoFs(dir), dir: '/', paths: ['run.sh'] });
    expect(git(dir, ['ls-files', '-s', 'run.sh']).slice(0, 6)).toBe('100755');
  });

  it('resolves a ref whose name is also a folder of refs (EISDIR from the adapter)', async () => {
    const dir = tempDir('geref-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, { 'a.md': 'a\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'init']);
    git(dir, ['branch', 'docs/x']);
    const fs = await isoFs(dir);
    await expect(iso.resolveRef({ fs, dir: '/', ref: 'docs' })).rejects.toBeInstanceOf(iso.Errors.NotFoundError);
    expect(await iso.resolveRef({ fs, dir: '/', ref: 'docs/x' })).toBe(git(dir, ['rev-parse', 'HEAD']));
  });
});

describe('merge', () => {
  it('reports the same conflicted files as git merge-tree on the Merge board fixture', async () => {
    const m = await fixture('merge-ready');
    const repo = await cli(m.layout.repo);
    const before = git(m.layout.repo, ['status', '--porcelain']);
    const expected = await repo.mergeTree('HEAD', 'main');
    expect(expected.clean).toBe(false);
    const fs = await isoFs(m.layout.repo);
    const err = await iso.merge({ fs, dir: '/', theirs: 'main', dryRun: true, author, committer: author }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(iso.Errors.MergeConflictError);
    const data = (err as InstanceType<typeof iso.Errors.MergeConflictError>).data;
    expect([...data.filepaths].sort()).toEqual(expected.conflicts.map((c) => c.path).sort());
    expect(git(m.layout.repo, ['status', '--porcelain'])).toBe(before); // dry run: nothing written
  });

  it('writes the same tree as git merge-tree for a clean merge', async () => {
    const dir = tempDir('gemerge-');
    git(dir, ['init', '-q', '-b', 'main']);
    const page = (tag: string) => Array.from({ length: 30 }, (_, i) => (i === 5 || i === 25 ? `${tag} ${i}` : `line ${i}`)).join('\n') + '\n';
    writeFiles(dir, { 'docs/a.md': page('base'), 'docs/b.md': 'b\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'base']);
    git(dir, ['switch', '-q', '-c', 'feature']);
    writeFiles(dir, { 'docs/a.md': page('base').replace('base 25', 'feature 25'), 'docs/c.md': 'c\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'feature']);
    git(dir, ['switch', '-q', 'main']);
    writeFiles(dir, { 'docs/a.md': page('base').replace('base 5', 'main 5'), 'docs/b.md': 'b2\n' });
    git(dir, ['commit', '-q', '-am', 'main']);
    const expected = await (await cli(dir)).mergeTree('main', 'feature');
    expect(expected.clean).toBe(true);
    const fs = await isoFs(dir);
    const r = await iso.merge({ fs, dir: '/', ours: 'main', theirs: 'feature', dryRun: true, author, committer: author });
    expect(r.tree).toBe(expected.treeOid);
  });

  it("isomorphic-git's own merge conflicts on a file renamed on one side and edited on the other, where git merges it cleanly (ours does: web-merge.test.ts)", async () => {
    const dir = tempDir('gemerge-');
    git(dir, ['init', '-q', '-b', 'main']);
    const page = Array.from({ length: 30 }, (_, i) => `line ${i} of the guide`).join('\n') + '\n';
    writeFiles(dir, { 'docs/setup.md': page });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'base']);
    git(dir, ['switch', '-q', '-c', 'feature']);
    git(dir, ['mv', 'docs/setup.md', 'docs/local-development.md']);
    git(dir, ['commit', '-q', '-m', 'rename']);
    git(dir, ['switch', '-q', 'main']);
    writeFiles(dir, { 'docs/setup.md': page.replace('line 10 of', 'line ten of') });
    git(dir, ['commit', '-q', '-am', 'edit']);
    const expected = await (await cli(dir)).mergeTree('main', 'feature');
    expect(expected.clean).toBe(true);
    const fs = await isoFs(dir);
    const err = await iso.merge({ fs, dir: '/', ours: 'main', theirs: 'feature', dryRun: true, author, committer: author }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(iso.Errors.MergeConflictError);
    expect((err as InstanceType<typeof iso.Errors.MergeConflictError>).data.deleteByTheirs).toEqual(['docs/setup.md']);
  });
});
