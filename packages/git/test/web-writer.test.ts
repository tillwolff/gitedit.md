/**
 * The web engine's writes (`createWebRepoWriter`, the web plan's phase 3) on a sparse partial clone, checked against
 * real git: git reads every result (`fsck`, `status`, `log`), the same commit made by git has the same id, the server
 * (`git http-backend`) receives only new objects, and fetch, pull, branch switches and push behave as the CLI engine's.
 */
import * as nodePath from 'node:path';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as iso from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { createIsoGitFs, type IsoGitFs } from '../src/web/fs';
import { readIndexEntries, writeIndexFile } from '../src/web/index-file';
import { diffTreeIds, flatTree, serializeTree } from '../src/web/objects';
import { createWebRepoReader } from '../src/web/reader';
import { fetchBlobs, sparseClone } from '../src/web/sparse-clone';
import { webStatus } from '../src/web/status';
import { appendSignoff, cleanupMessage, createWebRepoWriter, lineStat, type WebRepoWriter } from '../src/web/writer';
import { mergeText } from '../src/web/merge';
import { createHttpBackend, type HttpBackend } from './helpers/http-backend';
import { cleanupTempDirs, createTestFileSystem, git, gitTry, isolatedGitEnv, openRepo, packRef, tempDir, writeFiles } from './helpers/node';

beforeAll(() => {
  isolatedGitEnv();
  // Commits made with the git CLI here (the served repository, other people's pushes) get a fixed date before T0, so
  // the web writer's commits (T0 onwards) are never older than their parents. With the real clock they were once it
  // passed T0, and git's fast-forward check (`in_merge_bases`, which walks by commit date) then refused the push.
  vi.stubEnv('GIT_AUTHOR_DATE', '2026-12-14T09:00:00Z');
  vi.stubEnv('GIT_COMMITTER_DATE', '2026-12-14T09:00:00Z');
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await cleanupTempDirs();
});

const docs = (p: RelPath) => p.endsWith('.md') || p.endsWith('.png') || p.startsWith('.gitedit/');
const WHO = { name: 'Web User', email: 'web@example.com' };
const T0 = new Date('2026-12-14T10:00:00Z');

/** A served repository with pages and code, a web clone of it, and its writer. */
async function setup(o: { files?: Record<string, string | Uint8Array>; maxPackBytes?: number } = {}) {
  const root = tempDir('gewrite-');
  const work = nodePath.join(root, 'work');
  git(root, ['init', '-q', '-b', 'main', work]);
  writeFiles(
    work,
    o.files ?? {
      'README.md': '# Platform\n',
      'docs/guides/deploy.md': '# Deploy\n\nOne.\nTwo.\nThree.\n',
      'docs/guides/setup.md': '# Setup\n',
      'docs/img/logo.png': '\x89PNG\x00\x01',
      'src/main.ts': 'export const x = 1;\n',
      'src/deep/a/b.ts': 'export const b = 2;\n',
    },
  );
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'first']);
  const bare = nodePath.join(root, 'srv', 'repo.git');
  git(root, ['clone', '-q', '--bare', work, bare]);
  git(bare, ['config', 'uploadpack.allowFilter', 'true']);
  git(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const http = createHttpBackend(nodePath.join(root, 'srv'), isolatedGitEnv());
  const url = http.url('repo.git');
  const dir = nodePath.join(root, 'web');
  mkdirSync(dir);
  const fs = createIsoGitFs(await createTestFileSystem(dir));
  await sparseClone({ fs, http, url, include: docs, ...(o.maxPackBytes !== undefined ? { maxPackBytes: o.maxPackBytes } : {}) });
  let clock = T0.getTime();
  const writer = makeWriter(fs, http, url, () => new Date((clock += 60_000)));
  return { root, work, bare, http, url, dir, fs, writer, other: () => otherClone(root, bare) };
}

function makeWriter(fs: IsoGitFs, http: HttpBackend, url: string, now: () => Date, include: (p: RelPath) => boolean = docs): WebRepoWriter {
  return createWebRepoWriter({
    fs,
    include,
    status: () => webStatus({ fs, dir: '/', execBit: false }),
    transport: async () => ({ http }),
    fetchMissing: async (oids) => {
      await fetchBlobs({ fs, http, url, oids });
    },
    identity: async () => WHO,
    now,
    maxPackBytes: 50 * 1024 * 1024,
  });
}

/** Another person's full clone of the served repository, to push from. */
function otherClone(root: string, bare: string): string {
  const d = nodePath.join(root, `other-${Math.random().toString(36).slice(2)}`);
  git(root, ['clone', '-q', bare, d]);
  return d;
}

function looseObjects(dir: string): string[] {
  const out: string[] = [];
  const objects = nodePath.join(dir, '.git', 'objects');
  for (const d of readdirSync(objects)) if (/^[0-9a-f]{2}$/.test(d)) for (const f of readdirSync(nodePath.join(objects, d))) out.push(d + f);
  return out;
}

const porcelain = (dir: string) => git(dir, ['status', '--porcelain=v1', '--untracked-files=all']);

describe('commit messages', () => {
  const messages = [
    'Fix the deploy guide',
    'Fix the deploy guide\n',
    '  \n\nSubject   \n\n\n\nBody line  \n\t\n# not a comment here\n\n\n',
    'Subject\n\nBody\n\nReviewed-by: Someone <s@example.com>',
    'Subject\n\nBody\n\nSigned-off-by: Web User <web@example.com>',
    'Subject\n\nSigned-off-by: Other <o@example.com>\nnot a trailer',
    'Subject\r\nwith CRLF\r\n',
    'Key: value',
    'S\n\nBody\n# c1\n',
    'S\n\nBody\n\n# c\n\n# d\n',
    'S\n\nA: b\n# c\n',
    '# a\n# b\n',
  ];

  it('cleans up and signs off like git commit -F --signoff', () => {
    const dir = tempDir('gemsg-');
    git(dir, ['init', '-q', '-b', 'main']);
    for (const m of messages) {
      git(dir, ['commit', '-q', '--allow-empty', '-F', '-'], { input: m });
      expect(cleanupMessage(m)).toBe(`${git(dir, ['log', '-1', '--format=%B'])}\n`.replace(/\n+$/, '\n'));
      git(dir, ['commit', '-q', '--allow-empty', '--signoff', '-F', '-'], {
        input: m,
        env: { GIT_COMMITTER_NAME: WHO.name, GIT_COMMITTER_EMAIL: WHO.email },
      });
      expect(appendSignoff(cleanupMessage(m), WHO)).toBe(`${git(dir, ['log', '-1', '--format=%B'])}\n`.replace(/\n+$/, '\n'));
    }
  });

  it('handles long runs of line breaks and spaces in linear time (CodeQL js/polynomial-redos)', () => {
    const n = 200_000;
    const started = performance.now();
    expect(cleanupMessage(`S${' \t'.repeat(n)}x\n${'\n'.repeat(n)}`)).toBe(`S${' \t'.repeat(n)}x\n`);
    expect(appendSignoff(`S\n${'\n'.repeat(n)}`, WHO)).toBe(`S\n\nSigned-off-by: ${WHO.name} <${WHO.email}>\n`);
    expect(cleanupMessage(`S${' '.repeat(n)}a\n`)).toBe(`S${' '.repeat(n)}a\n`);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('counts lines as git --numstat does', () => {
    const dir = tempDir('gestat-');
    git(dir, ['init', '-q', '-b', 'main']);
    const pairs: [string, string][] = [
      ['', 'a\nb\n'],
      ['a\nb\nc\n', 'a\nc\n'],
      ['a\nb\nc\nd\ne\n', 'a\nB\nc\nD\ne\nf\n'],
      ['x\n', 'x'],
    ];
    for (const [a, b] of pairs) {
      writeFiles(dir, { 'f.txt': a });
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-q', '--allow-empty', '-m', 'a']);
      writeFiles(dir, { 'f.txt': b });
      const [add, del] = git(dir, ['diff', '--numstat', '--', 'f.txt']).split('\t').map(Number);
      expect(lineStat(new TextEncoder().encode(a), new TextEncoder().encode(b))).toEqual({ additions: add, deletions: del });
    }
  });

  it('merges text like diff3: separate lines combine, the same lines conflict', () => {
    const t = (s: string) => new TextEncoder().encode(s);
    const out = mergeText(t('a\nb\nc\nd\n'), t('A\nb\nc\nd\n'), t('a\nb\nc\nD\n'));
    expect(new TextDecoder().decode(out!)).toBe('A\nb\nc\nD\n');
    expect(mergeText(t('a\n'), t('b\n'), t('c\n'))).toBeNull();
    expect(mergeText(t('a\0'), t('b\0'), t('c\0'))).toBeNull();
    // Bytes stay bytes: a BOM and a Latin-1 é in lines nobody changed come out as they went in (review).
    const bytes = (...parts: (string | number[])[]) => Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...t(p)] : p)));
    const bom = [0xef, 0xbb, 0xbf];
    expect(mergeText(bytes(bom, 'a\nb\nc\n'), bytes(bom, 'A\nb\nc\n'), bytes(bom, 'a\nb\nC\n'))).toEqual(bytes(bom, 'A\nb\nC\n'));
    expect(mergeText(bytes('a\ncaf', [0xe9], '\nc\n'), bytes('A\ncaf', [0xe9], '\nc\n'), bytes('a\ncaf', [0xe9], '\nC\n'))).toEqual(
      bytes('A\ncaf', [0xe9], '\nC\n'),
    );
    expect(new TextDecoder().decode(mergeText(t('x\nü\ny\n'), t('X\nü\ny\n'), t('x\nü\nY\n'))!)).toBe('X\nü\nY\n');
  });
});

describe('commit', () => {
  it('makes the commit git makes, writing only the trees on the changed path', async () => {
    const s = await setup();
    const before = new Set(looseObjects(s.dir));
    writeFiles(s.dir, { 'docs/guides/deploy.md': '# Deploy\n\nOne.\nTwo, changed.\nThree.\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    const r = await s.writer.commit({ message: 'Fix the deploy guide\n\nMore words.' });
    expect(r.summary).toEqual({ files: 1, additions: 1, deletions: 1 });
    expect(r.branch).toBe('main');
    // New objects: the blob, three trees (docs/guides, docs, root) and the commit; nothing for src/.
    const added = looseObjects(s.dir).filter((x) => !before.has(x));
    expect(added).toHaveLength(5);
    // git reads it, and the same commit made by git has the same id.
    expect(git(s.dir, ['fsck', '--strict', '--no-dangling'])).toBe('');
    expect(porcelain(s.dir)).toBe('');
    const cli = s.other();
    writeFiles(cli, { 'docs/guides/deploy.md': '# Deploy\n\nOne.\nTwo, changed.\nThree.\n' });
    git(cli, ['add', '-A']);
    const c = await iso.readCommit({ fs: s.fs, dir: '/', oid: r.oid });
    const date = (p: { timestamp: number; timezoneOffset: number }) => {
      const east = -p.timezoneOffset;
      return `@${p.timestamp} ${east >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(east) / 60)).padStart(2, '0')}${String(Math.abs(east) % 60).padStart(2, '0')}`;
    };
    git(cli, ['commit', '-q', '-F', '-'], {
      input: 'Fix the deploy guide\n\nMore words.',
      env: {
        GIT_AUTHOR_NAME: WHO.name,
        GIT_AUTHOR_EMAIL: WHO.email,
        GIT_AUTHOR_DATE: date(c.commit.author),
        GIT_COMMITTER_NAME: WHO.name,
        GIT_COMMITTER_EMAIL: WHO.email,
        GIT_COMMITTER_DATE: date(c.commit.committer),
      },
    });
    expect(git(cli, ['rev-parse', 'HEAD'])).toBe(r.oid);
  });

  it('commits new, deleted and moved files, and refuses an empty commit', async () => {
    const s = await setup();
    await expect(s.writer.commit({ message: 'nothing' })).rejects.toMatchObject({ code: 'NOTHING_TO_COMMIT' });
    writeFiles(s.dir, { 'docs/new/page.md': '# New\n' });
    git(s.dir, ['mv', '-k', 'docs/guides/setup.md', 'docs/guides/install.md']);
    // undo git's own index change: the web writer records the move itself
    git(s.dir, ['reset', '-q']);
    await s.writer.recordMoves([{ from: 'docs/guides/setup.md' as RelPath, to: 'docs/guides/install.md' as RelPath }]);
    const { repo } = await openRepo(s.dir);
    const st = await repo.status();
    expect(st.find((e) => e.path === 'docs/guides/install.md')).toMatchObject({ index: 'renamed', origPath: 'docs/guides/setup.md' });
    await s.writer.stage(['docs/new/page.md' as RelPath]);
    const r = await s.writer.commit({ message: 'Add and move', signoff: true });
    repo.dispose();
    expect(git(s.dir, ['log', '-1', '--format=%B']).trim()).toBe('Add and move\n\nSigned-off-by: Web User <web@example.com>');
    expect(git(s.dir, ['show', '--name-status', '--format=', '-M', r.oid]).split('\n').sort()).toEqual([
      'A\tdocs/new/page.md',
      'R100\tdocs/guides/setup.md\tdocs/guides/install.md',
    ]);
    expect(porcelain(s.dir)).toBe('');
    expect(git(s.dir, ['fsck', '--strict', '--no-dangling'])).toBe('');
  });

  it('needs a name and email', async () => {
    const s = await setup();
    const w = createWebRepoWriter({ fs: s.fs, include: docs, status: async () => [], maxPackBytes: 1 << 20 });
    writeFiles(s.dir, { 'docs/x.md': 'x\n' });
    await w.stage(['docs/x.md' as RelPath]);
    await expect(w.commit({ message: 'x' })).rejects.toMatchObject({ code: 'CONFIG_INVALID', details: { reason: 'web-identity' } });
    // A line break or `<` would break the commit's header lines (review).
    const bad = createWebRepoWriter({
      fs: s.fs,
      include: docs,
      status: async () => [],
      maxPackBytes: 1 << 20,
      identity: async () => ({ name: 'Eve\ncommitter Mallory <m@x>', email: 'eve@example.com' }),
    });
    await expect(bad.commit({ message: 'x' })).rejects.toMatchObject({ code: 'CONFIG_INVALID', details: { reason: 'web-identity' } });
    // An empty message stays empty with a sign-off, as git aborts it (review).
    await expect(s.writer.commit({ message: '  \n', signoff: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('unstage, discard, restore', () => {
  it('leave the index and files as git restore does', async () => {
    const s = await setup();
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'changed\n', 'docs/guides/setup.md': 'also\n', 'docs/untracked.md': 'u\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath, 'docs/guides/setup.md' as RelPath]);
    expect(porcelain(s.dir)).toBe('M  docs/guides/deploy.md\nM  docs/guides/setup.md\n?? docs/untracked.md');
    await s.writer.unstage(['docs/guides/deploy.md' as RelPath]);
    expect(porcelain(s.dir)).toBe(' M docs/guides/deploy.md\nM  docs/guides/setup.md\n?? docs/untracked.md');
    await s.writer.discard(['docs/guides/deploy.md' as RelPath, 'docs/untracked.md' as RelPath]);
    expect(porcelain(s.dir)).toBe('M  docs/guides/setup.md');
    await s.writer.restore(['docs/guides/setup.md' as RelPath], { source: 'HEAD', staged: true });
    expect(porcelain(s.dir)).toBe('');
    // The files outside the checkout are still in the index, untouched.
    expect(git(s.dir, ['ls-files', '-t', 'src']).split('\n')).toEqual(['S src/deep/a/b.ts', 'S src/main.ts']);
    // A path neither the version nor git knows is refused, as git restore does, and an untracked file stays (review).
    writeFiles(s.dir, { 'docs/mine.md': 'mine\n' });
    await expect(s.writer.restore(['docs/mine.md' as RelPath], { source: 'HEAD' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(porcelain(s.dir)).toBe('?? docs/mine.md');
  });
});

describe('push', () => {
  it('sends only the new objects, and the server has a valid repository', async () => {
    const s = await setup();
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'pushed\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    const c = await s.writer.commit({ message: 'Push me' });
    const up = s.http.stats.bytesUp;
    const r = await s.writer.push();
    expect(r).toMatchObject({ remote: 'origin', ref: 'refs/heads/main', outcome: 'pushed' });
    expect(s.http.stats.bytesUp - up).toBeLessThan(2000);
    expect(git(s.bare, ['rev-parse', 'main'])).toBe(c.oid);
    expect(git(s.bare, ['fsck', '--strict', '--no-dangling'])).toBe('');
    expect(git(s.dir, ['rev-parse', 'origin/main'])).toBe(c.oid);
    expect(await s.writer.push()).toMatchObject({ outcome: 'up-to-date' });
  });

  it('refuses when the remote has commits this branch lacks', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/setup.md': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'mine\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    await s.writer.commit({ message: 'mine' });
    await expect(s.writer.push()).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
    // Force with lease: the remote tip was never fetched, so the lease does not hold either.
    await expect(s.writer.push({ forceWithLease: true })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
  });

  it('publishes a new branch with its upstream, and deletes it on the remote', async () => {
    const s = await setup();
    await s.writer.createBranch('docs/fix');
    await expect(s.writer.createBranch('docs/fix')).rejects.toMatchObject({ code: 'BRANCH_EXISTS' });
    await expect(s.writer.createBranch('docs')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(s.writer.createBranch('bad name')).rejects.toMatchObject({ code: 'INVALID_REF' });
    // A name that would end its config section early (F58 security review, S5).
    await expect(s.writer.createBranch('x"]\n[core]')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(s.writer.createBranch('say"hi')).rejects.toMatchObject({ code: 'INVALID_REF' });
    // One made elsewhere (or before) can still be deleted.
    // Packed, because Windows cannot create the loose ref file `refs/heads/say"hi` (`git branch` fails there).
    packRef(nodePath.join(s.dir, '.git'), 'refs/heads/say"hi', git(s.dir, ['rev-parse', 'HEAD']));
    await s.writer.deleteBranch('say"hi');
    expect(git(s.dir, ['branch', '--list', 'say*'])).toBe('');
    await s.writer.checkout('docs/fix', { localChanges: 'carry' });
    writeFiles(s.dir, { 'docs/guides/setup.md': 'on a branch\n' });
    await s.writer.stage(['docs/guides/setup.md' as RelPath]);
    await s.writer.commit({ message: 'On a branch' });
    expect(await s.writer.push({ setUpstream: true })).toMatchObject({ outcome: 'created', ref: 'refs/heads/docs/fix' });
    expect(git(s.dir, ['rev-parse', '--abbrev-ref', '@{u}'])).toBe('origin/docs/fix');
    expect(git(s.bare, ['log', '-1', '--format=%s', 'docs/fix'])).toBe('On a branch');
    await expect(s.writer.deleteRemoteBranch('origin/main')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { reason: 'default-branch' } });
    expect(await s.writer.deleteRemoteBranch('origin/docs/fix')).toMatchObject({ outcome: 'deleted' });
    expect(gitTry(s.bare, ['rev-parse', '--verify', '-q', 'refs/heads/docs/fix']).status).not.toBe(0);
    await expect(s.writer.deleteRemoteBranch('origin/docs/fix')).rejects.toMatchObject({ code: 'INVALID_REF' });
  });
});

describe('unpushed', () => {
  // What git counts as only here: `git rev-list --count HEAD --not --remotes`.
  const gitCount = (dir: string) => Number(git(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes']));
  const commit = async (s: Awaited<ReturnType<typeof setup>>, text: string) => {
    writeFiles(s.dir, { 'docs/guides/deploy.md': `${text}\n` });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    return s.writer.commit({ message: text });
  };

  it('counts the commits no remote-tracking branch has, as git does', async () => {
    const s = await setup();
    expect(await s.writer.unpushed()).toBe(0);
    await commit(s, 'one');
    await commit(s, 'two');
    expect(await s.writer.unpushed()).toBe(2);
    expect(gitCount(s.dir)).toBe(2);
    // A branch without an upstream: its own commit and the two of main below it.
    await s.writer.createBranch('docs/new');
    await s.writer.checkout('docs/new', { localChanges: 'carry' });
    await commit(s, 'three');
    expect(await s.writer.unpushed()).toBe(3);
    expect(gitCount(s.dir)).toBe(3);
    // Published: only main's two are left, and they are on the remote too once main is pushed.
    await s.writer.push({ setUpstream: true });
    expect(await s.writer.unpushed()).toBe(0);
    await s.writer.checkout('main', { localChanges: 'carry' });
    expect(await s.writer.unpushed()).toBe(0);
    expect(gitCount(s.dir)).toBe(0);
  });

  it('refuses to put back a set-aside new file whose name is not NFC, writing nothing (F58 review part 2)', async () => {
    const s = await setup();
    const nfd = 'docs/cafe\u0301.md';
    // Set aside by git itself: the browser could not have stored the name.
    writeFiles(s.dir, { [nfd]: 'set aside\n' });
    git(s.dir, ['stash', 'push', '-q', '--include-untracked', '-m', 'odd name']);
    const oid = git(s.dir, ['rev-parse', 'refs/stash']);
    expect(readdirSync(nodePath.join(s.dir, 'docs')).filter((n) => n.startsWith('caf'))).toEqual([]);
    await expect(s.writer.stashApply(oid)).rejects.toMatchObject({ code: 'UNSUPPORTED', details: { reason: 'web-nfd-name', paths: [nfd] } });
    expect(readdirSync(nodePath.join(s.dir, 'docs')).filter((n) => n.startsWith('caf'))).toEqual([]);
    expect(git(s.dir, ['rev-parse', 'refs/stash'])).toBe(oid);
  });

  it('refuses a version whose tree has an entry with an empty name, and leaves the page it would stand for alone (round 3 review, R3-11)', async () => {
    // Regression: no git program writes such a tree and git refuses it, but isomorphic-git reads it. `docs//x.md` was
    // left out of the checkout by the clone (index only) and then written or deleted as `docs/x.md` by a switch or a
    // pull, past the check for uncommitted changes. git's own server does not send such a tree, so what such a clone
    // left is put into the repository by hand.
    for (const next of ['removed', 'changed'] as const) {
      const s = await setup();
      const g = { fs: s.fs, dir: '/', gitdir: '/.git' };
      const store = { fs: s.fs, cache: {} };
      const blob = (text: string) => iso.writeBlob({ ...g, blob: new TextEncoder().encode(text) });
      const tree = (entries: readonly { name: string; mode: string; oid: string }[]) =>
        iso.writeObject({ ...g, type: 'tree', object: serializeTree(entries), format: 'content' });
      const entriesOf = async (oid: string) => (await iso.readTree({ ...g, oid })).tree.map((e) => ({ name: e.path, mode: e.mode, oid: e.oid }));
      const base = await iso.resolveRef({ ...g, ref: 'refs/heads/main' });
      const top = await entriesOf((await iso.readCommit({ ...g, oid: base })).commit.tree);
      const docsEntries = await entriesOf(top.find((e) => e.name === 'docs')!.oid);
      /** main's tree with `docs//x.md` (a folder with an empty name in `docs`), or without it. */
      const treeWith = async (text: string | null) => {
        const hidden = text === null ? [] : [{ name: '', mode: '040000', oid: await tree([{ name: 'x.md', mode: '100644', oid: await blob(text) }]) }];
        const docsTree = await tree([...docsEntries, ...hidden]);
        return tree(top.map((e) => (e.name === 'docs' ? { ...e, oid: docsTree } : e)));
      };
      const who = { name: 'Somebody', email: 'somebody@example.com', timestamp: 1797500000, timezoneOffset: 0 };
      const commit = (t: string, parent: string) =>
        iso.writeCommit({ ...g, commit: { message: 'next\n', tree: t, parent: [parent], author: who, committer: who } });
      const odd = await treeWith('hidden\n');
      const c1 = await commit(odd, base);
      const c2 = await commit(await treeWith(next === 'removed' ? null : 'from the git host\n'), c1);
      const indexPath = nodePath.join(s.dir, '.git', 'index');
      writeFileSync(
        indexPath,
        await writeIndexFile([
          ...readIndexEntries(new Uint8Array(readFileSync(indexPath))),
          { path: 'docs//x.md' as RelPath, oid: await blob('hidden\n'), mode: '100644', stat: null, skipWorktree: true },
        ]),
      );
      await iso.writeRef({ ...g, ref: 'refs/heads/main', value: c1, force: true });
      await iso.writeRef({ ...g, ref: 'refs/heads/next', value: c2, force: true });
      // The user's own new page, not committed.
      writeFiles(s.dir, { 'docs/x.md': '# My new page\n' });

      const refused = { code: 'GIT_FAILED', details: { reason: 'empty-tree-name' } };
      await expect(s.writer.checkout('next', { localChanges: 'carry' })).rejects.toMatchObject(refused);
      expect(readFileSync(nodePath.join(s.dir, 'docs', 'x.md'), 'utf8')).toBe('# My new page\n');
      expect(git(s.dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
      // Every walk over such a tree refuses it: the one that lists a version's files, and the one that compares two.
      await expect(flatTree(store, odd)).rejects.toMatchObject(refused);
      await expect(diffTreeIds(store, (await iso.readCommit({ ...g, oid: base })).commit.tree, odd)).rejects.toMatchObject(refused);
      const reader = createWebRepoReader({
        fs: s.fs,
        location: { root: s.dir, gitDir: '', commonDir: '', isBare: false, isLinkedWorktree: false, objectFormat: 'sha1' },
      });
      await expect(reader.readBlob(c1, 'docs/guides/deploy.md' as RelPath)).rejects.toMatchObject(refused);
      // A version without the odd tree still reads.
      expect(new TextDecoder().decode((await reader.readBlob(base, 'README.md' as RelPath)).bytes)).toBe('# Platform\n');
    }
  });

  it('counts what is only in this browser across every branch, and the changed files (F58 security review, S2)', async () => {
    const s = await setup();
    expect(await s.writer.localOnly()).toEqual({ commits: 0, branches: 0, files: 0, stashes: 0 });
    await commit(s, 'one');
    await s.writer.createBranch('docs/a');
    await s.writer.checkout('docs/a', { localChanges: 'carry' });
    await commit(s, 'two');
    await commit(s, 'three');
    await s.writer.checkout('main', { localChanges: 'carry' });
    // main's one, and docs/a's two of its own (its copy of one is counted once).
    expect(await s.writer.localOnly()).toEqual({ commits: 3, branches: 2, files: 0, stashes: 0 });
    expect(Number(git(s.dir, ['rev-list', '--count', '--branches', '--not', '--remotes']))).toBe(3);
    writeFiles(s.dir, { 'docs/guides/setup.md': 'changed\n', 'docs/new.md': 'new\n' });
    expect(await s.writer.localOnly()).toMatchObject({ files: 2 });
    await s.writer.push({ branch: 'docs/a', setUpstream: true });
    expect(await s.writer.localOnly()).toEqual({ commits: 0, branches: 0, files: 2, stashes: 0 });
    // Set aside, the changes are in no file any more but still only here (F58 review part 2).
    await s.writer.stashPush('Changes set aside on main', { includeUntracked: true });
    expect(await s.writer.localOnly()).toEqual({ commits: 0, branches: 0, files: 0, stashes: 1 });
  });

  it('is 0 behind the remote, and counts the whole history when no remote branch is known (F58 security review, S2)', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/setup.md': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    await s.writer.fetch();
    expect(await s.writer.unpushed()).toBe(0);
    expect(gitCount(s.dir)).toBe(0);
    await commit(s, 'mine');
    expect(await s.writer.unpushed()).toBe(1);
    // A remote-tracking branch pruned away (the remote deleted it): the others still count.
    git(s.dir, ['update-ref', 'refs/remotes/origin/gone', 'HEAD']);
    expect(await s.writer.unpushed()).toBe(0);
    git(s.dir, ['update-ref', '-d', 'refs/remotes/origin/gone']);
    expect(await s.writer.unpushed()).toBe(1);
    // No remote-tracking branch at all: as far as this repository knows, no remote has any of it (as git counts).
    git(s.dir, ['update-ref', '-d', 'refs/remotes/origin/main']);
    expect(await s.writer.unpushed()).toBe(Number(git(s.dir, ['rev-list', '--count', 'HEAD'])));
    expect(gitCount(s.dir)).toBe(Number(git(s.dir, ['rev-list', '--count', 'HEAD'])));
  });
});

describe('branches', () => {
  it('switch files, keep uncommitted changes that do not overlap, refuse ones that do', async () => {
    const s = await setup();
    const o = s.other();
    git(o, ['switch', '-q', '-c', 'docs/other']);
    writeFiles(o, { 'docs/guides/setup.md': 'other branch\n', 'docs/only-there.md': 'x\n', 'src/main.ts': 'changed code\n' });
    git(o, ['add', '-A']);
    git(o, ['commit', '-qm', 'other']);
    git(o, ['push', '-q', '-u', 'origin', 'docs/other']);
    await s.writer.fetch();
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'my edit\n' });
    const r = await s.writer.checkout('origin/docs/other', { localChanges: 'carry' });
    expect(r).toMatchObject({ branch: 'docs/other', createdFrom: 'origin/docs/other' });
    expect(git(s.dir, ['rev-parse', '--abbrev-ref', '@{u}'])).toBe('origin/docs/other');
    expect(porcelain(s.dir)).toBe(' M docs/guides/deploy.md');
    expect(git(s.dir, ['show', ':docs/only-there.md'])).toBe('x');
    // Outside the checkout: in the index with the new id, not on disk.
    expect(git(s.dir, ['ls-files', '-t', 'src/main.ts'])).toBe('S src/main.ts');
    expect(git(s.dir, ['rev-parse', ':src/main.ts'])).toBe(git(o, ['rev-parse', 'HEAD:src/main.ts']));
    writeFiles(s.dir, { 'docs/guides/setup.md': 'overlapping\n' });
    await expect(s.writer.checkout('main', { localChanges: 'carry' })).rejects.toMatchObject({
      code: 'DIRTY_WORKTREE',
      details: { paths: ['docs/guides/setup.md'] },
    });
    await expect(s.writer.checkout('main', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    expect(git(s.dir, ['branch', '--show-current'])).toBe('docs/other');
    await s.writer.discard(['docs/guides/setup.md' as RelPath]);
    await s.writer.checkout('main', { localChanges: 'carry' });
    expect(porcelain(s.dir)).toBe(' M docs/guides/deploy.md');
    expect(git(s.dir, ['ls-files', 'docs/only-there.md'])).toBe('');
    expect(gitTry(s.dir, ['cat-file', '-e', 'HEAD:docs/only-there.md']).status).not.toBe(0);
    expect(readdirSync(nodePath.join(s.dir, 'docs'))).not.toContain('only-there.md');
    expect(git(s.dir, ['fsck', '--no-dangling'])).toBe('');
  });

  it('looks at a file where an entry is marked as left out, before a switch writes or removes it (review of the round 3 fixes)', async () => {
    // Regression: the check for uncommitted changes trusted the mark (skip-worktree), the write trusted the checkout
    // rule. Where the two disagree (the rule takes in a kind of file that an earlier clone left out, and the user made
    // such a file since), a switch replaced or deleted the user's file without a word. git looks at such a file too.
    const s = await setup();
    const wider = makeWriter(
      s.fs,
      s.http,
      s.url,
      () => new Date('2026-12-14T11:00:00Z'),
      (p) => docs(p) || p.endsWith('.ts'),
    );
    const o = s.other();
    git(o, ['switch', '-q', '-c', 'docs/other']);
    writeFiles(o, { 'src/main.ts': 'changed code\n' });
    git(o, ['rm', '-q', 'src/deep/a/b.ts']);
    git(o, ['commit', '-qam', 'other']);
    git(o, ['push', '-q', '-u', 'origin', 'docs/other']);
    await wider.fetch();
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('S src/deep/a/b.ts\nS src/main.ts');
    // The user's own files where the clone left the repository's out. Status does not show them (as in git).
    writeFiles(s.dir, { 'src/main.ts': 'my own\n', 'src/deep/a/b.ts': 'mine too\n' });
    expect(porcelain(s.dir)).toBe('');
    await expect(wider.checkout('origin/docs/other', { localChanges: 'fail' })).rejects.toMatchObject({
      code: 'DIRTY_WORKTREE',
      details: { paths: ['src/deep/a/b.ts', 'src/main.ts'] },
    });
    await expect(wider.checkout('origin/docs/other', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    expect(readFileSync(nodePath.join(s.dir, 'src', 'main.ts'), 'utf8')).toBe('my own\n');
    expect(readFileSync(nodePath.join(s.dir, 'src', 'deep', 'a', 'b.ts'), 'utf8')).toBe('mine too\n');
    expect(git(s.dir, ['branch', '--show-current'])).toBe('main');
    // No file there, or the file the index has: nothing of the user's is lost, and the switch checks the file out.
    rmSync(nodePath.join(s.dir, 'src', 'deep'), { recursive: true });
    writeFiles(s.dir, { 'src/main.ts': 'export const x = 1;\n' });
    await wider.checkout('origin/docs/other', { localChanges: 'fail' });
    expect(readFileSync(nodePath.join(s.dir, 'src', 'main.ts'), 'utf8')).toBe('changed code\n');
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('H src/main.ts');
    expect(porcelain(s.dir)).toBe('');
  });

  it('checks what is in the way before a switch changes anything, and replaces a folder by a file (review)', async () => {
    // A folder named like a page (`docs/old.md/`), so both shapes are inside the checkout.
    const s = await setup({ files: { 'README.md': '# Platform\n', 'docs/old.md/inner.md': 'inner\n' } });
    const o = s.other();
    git(o, ['switch', '-q', '-c', 'docs/x']);
    git(o, ['rm', '-rq', 'docs/old.md']);
    writeFiles(o, { 'docs/old.md': 'one page now\n', 'docs/notes.md/a.md': 'a\n' });
    git(o, ['add', '-A']);
    git(o, ['commit', '-qm', 'reshape']);
    git(o, ['push', '-q', '-u', 'origin', 'docs/x']);
    await s.writer.fetch();
    const headBefore = git(s.dir, ['rev-parse', 'HEAD']);

    // A local branch `docs` cannot sit next to `docs/x`: refused before the files change.
    await s.writer.createBranch('docs');
    await expect(s.writer.checkout('origin/docs/x', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'INVALID_REF' });
    expect(git(s.dir, ['branch', '--show-current'])).toBe('main');
    expect(porcelain(s.dir)).toBe('');
    await s.writer.deleteBranch('docs');

    // An untracked file where an incoming page needs a folder: refused, nothing changed.
    writeFiles(s.dir, { 'docs/notes.md': 'my notes\n' });
    await expect(s.writer.checkout('origin/docs/x', { localChanges: 'carry' })).rejects.toMatchObject({
      code: 'DIRTY_WORKTREE',
      details: { paths: ['docs/notes.md'], reason: 'in-the-way' },
    });
    expect(git(s.dir, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(porcelain(s.dir)).toBe('?? docs/notes.md');
    rmSync(nodePath.join(s.dir, 'docs', 'notes.md'));

    // The tracked folder `docs/old.md/` goes, the page `docs/old.md` comes.
    await s.writer.checkout('origin/docs/x', { localChanges: 'carry' });
    expect(porcelain(s.dir)).toBe('');
    expect(readFileSync(nodePath.join(s.dir, 'docs', 'old.md'), 'utf8')).toBe('one page now\n');
    expect(readFileSync(nodePath.join(s.dir, 'docs', 'notes.md', 'a.md'), 'utf8')).toBe('a\n');
    expect(git(s.dir, ['fsck', '--no-dangling'])).toBe('');
  });

  it('delete only merged branches unless forced', async () => {
    const s = await setup();
    await s.writer.createBranch('topic');
    await s.writer.deleteBranch('topic');
    await s.writer.createBranch('topic');
    await s.writer.checkout('topic', { localChanges: 'carry' });
    writeFiles(s.dir, { 'docs/t.md': 't\n' });
    await s.writer.stage(['docs/t.md' as RelPath]);
    await s.writer.commit({ message: 't' });
    await expect(s.writer.deleteBranch('topic')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await s.writer.checkout('main', { localChanges: 'carry' });
    await expect(s.writer.deleteBranch('topic')).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'unmerged' } });
    await s.writer.deleteBranch('topic', { force: true });
    expect(git(s.dir, ['branch', '--list', 'topic'])).toBe('');
  });
});

describe('fetch and pull', () => {
  it('fetches only the new history, without file contents, and prunes gone branches', async () => {
    const s = await setup();
    const o = s.other();
    git(o, ['push', '-q', 'origin', 'main:gone-soon']);
    await s.writer.fetch();
    expect(git(s.dir, ['branch', '-r'])).toContain('origin/gone-soon');
    writeFiles(o, { 'docs/guides/setup.md': 'remote change\n' });
    git(o, ['commit', '-qam', 'remote']);
    git(o, ['push', '-q', 'origin', 'main', ':gone-soon']);
    const down = s.http.stats.bytesDown;
    const r = await s.writer.fetch({ prune: true });
    expect(s.http.stats.bytesDown - down).toBeLessThan(4000);
    expect(r.updatedRefs.map((x) => x.ref).sort()).toEqual(['refs/remotes/origin/gone-soon', 'refs/remotes/origin/main']);
    expect(git(s.dir, ['branch', '-r'])).not.toContain('gone-soon');
    // The new commit's file is not here until it is checked out.
    expect(gitTry(s.dir, ['cat-file', '-e', `${git(o, ['rev-parse', 'HEAD:docs/guides/setup.md'])}`]).status).not.toBe(0);
    const snap = await createWebRepoReader({
      fs: s.fs,
      location: { root: s.dir, gitDir: '', commonDir: '', isBare: false, isLinkedWorktree: false, objectFormat: 'sha1' },
    }).snapshot();
    expect(snap.upstream).toMatchObject({ behind: 1, ahead: 0 });
  });

  it('fast-forwards, downloading the files it checks out and carrying edits that combine', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/deploy.md': '# Deploy\n\nOne, theirs.\nTwo.\nThree.\n', 'docs/added.md': 'added\n' });
    git(o, ['add', '-A']);
    git(o, ['commit', '-qm', 'theirs']);
    git(o, ['push', '-q']);
    // An uncommitted edit of another line of the same page: combined, still uncommitted.
    writeFiles(s.dir, { 'docs/guides/deploy.md': '# Deploy\n\nOne.\nTwo.\nThree, mine.\n' });
    const r = await s.writer.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ outcome: 'fast-forward', head: git(o, ['rev-parse', 'HEAD']) });
    expect(git(s.dir, ['show', ':docs/guides/deploy.md'])).toBe('# Deploy\n\nOne, theirs.\nTwo.\nThree.');
    expect(porcelain(s.dir)).toBe(' M docs/guides/deploy.md');
    expect(git(s.dir, ['diff'])).toContain('+Three, mine.');
    expect(git(s.dir, ['diff'])).not.toContain('+One, theirs');
    expect(await s.writer.pull({ strategy: 'rebase' })).toMatchObject({ outcome: 'up-to-date' });
  });

  it('refuses before changing anything when an uncommitted edit overlaps', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/deploy.md': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'mine\n' });
    const head = git(s.dir, ['rev-parse', 'HEAD']);
    await expect(s.writer.pull({ strategy: 'rebase' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { reason: 'overlap' } });
    expect(git(s.dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(porcelain(s.dir)).toBe(' M docs/guides/deploy.md');
  });

  it('rebases local commits onto the remote, then pushes a straight history', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/deploy.md': '# Deploy\n\nOne, theirs.\nTwo.\nThree.\n', 'src/main.ts': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    writeFiles(s.dir, { 'docs/guides/deploy.md': '# Deploy\n\nOne.\nTwo.\nThree, mine.\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    const mine = await s.writer.commit({ message: 'Mine' });
    const r = await s.writer.pull({ strategy: 'rebase' });
    expect(r.outcome).toBe('rebased');
    expect(git(s.dir, ['log', '--format=%s', '-3'])).toBe('Mine\ntheirs\nfirst');
    expect(git(s.dir, ['log', '-1', '--format=%an %ae %at']).split(' ').slice(0, 2)).toEqual(['Web', 'User']);
    expect(git(s.dir, ['rev-parse', 'HEAD'])).not.toBe(mine.oid);
    expect(git(s.dir, ['show', 'HEAD:docs/guides/deploy.md'])).toBe('# Deploy\n\nOne, theirs.\nTwo.\nThree, mine.');
    expect(porcelain(s.dir)).toBe('');
    expect(await s.writer.push()).toMatchObject({ outcome: 'pushed' });
    expect(git(s.bare, ['rev-list', '--count', '--merges', 'main'])).toBe('0');
    expect(git(s.bare, ['fsck', '--strict', '--no-dangling'])).toBe('');
  });

  it('replays parents before children even when a clock was wrong (review)', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/setup.md': '# Setup\n\nTheirs.\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    // The first local commit from a machine whose clock ran years ahead, the second one made here after it.
    writeFiles(s.dir, { 'docs/guides/deploy.md': '# Deploy\n\nOne, first.\nTwo.\nThree.\n' });
    git(s.dir, ['commit', '-qam', 'First, clock ahead'], { env: { GIT_COMMITTER_DATE: '2031-01-01T00:00:00Z', GIT_AUTHOR_DATE: '2031-01-01T00:00:00Z' } });
    writeFiles(s.dir, { 'docs/guides/deploy.md': '# Deploy\n\nOne, first.\nTwo.\nThree, second.\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    await s.writer.commit({ message: 'Second' });
    expect((await s.writer.pull({ strategy: 'rebase' })).outcome).toBe('rebased');
    expect(git(s.dir, ['log', '--format=%s', '-4'])).toBe('Second\nFirst, clock ahead\ntheirs\nfirst');
    expect(git(s.dir, ['show', 'HEAD:docs/guides/deploy.md'])).toBe('# Deploy\n\nOne, first.\nTwo.\nThree, second.');
  });

  it('merges with the merge strategy', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/setup.md': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'mine\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    const mine = await s.writer.commit({ message: 'Mine' });
    const r = await s.writer.pull({ strategy: 'merge' });
    expect(r.outcome).toBe('merged');
    expect(git(s.dir, ['rev-parse', 'HEAD^1'])).toBe(mine.oid);
    expect(git(s.dir, ['rev-parse', 'HEAD^2'])).toBe(git(o, ['rev-parse', 'HEAD']));
    expect(git(s.dir, ['log', '-1', '--format=%s'])).toBe(`Merge branch 'main' of ${s.url}`);
    expect(porcelain(s.dir)).toBe('');
    await expect(s.writer.pull({ strategy: 'ff-only', override: true })).resolves.toMatchObject({ outcome: 'up-to-date' });
  });

  // P10.9 of the review of the follow-up commits: the message of a pull's merge names the remote's address, and the
  // commit is pushed. An address with a token in it (a folder of the computer, once a pull runs there) went in whole.
  it.each(['merged', 'conflicts'] as const)("leaves the address's user name and password out of the merge message: %s", async (outcome) => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, outcome === 'merged' ? { 'docs/guides/setup.md': 'theirs\n' } : { 'docs/guides/deploy.md': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'mine\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    await s.writer.commit({ message: 'Mine' });
    git(s.dir, ['remote', 'set-url', 'origin', s.url.replace('://', '://maria:SECRET-token@')]);
    expect((await s.writer.pull({ strategy: 'merge' })).outcome).toBe(outcome);
    const message = outcome === 'merged' ? git(s.dir, ['log', '-1', '--format=%B']) : readFileSync(nodePath.join(s.dir, '.git/MERGE_MSG'), 'utf8');
    expect(message.split('\n')[0]).toBe(`Merge branch 'main' of ${s.url}`);
    expect(message).not.toContain('SECRET');
  });

  it('stops at a conflict with nothing changed, and ff-only refuses a diverged branch', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/deploy.md': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'mine\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    const mine = await s.writer.commit({ message: 'Mine' });
    await expect(s.writer.pull({ strategy: 'rebase' })).rejects.toMatchObject({
      code: 'MERGE_CONFLICT',
      details: { reason: 'web-conflict', paths: ['docs/guides/deploy.md'] },
    });
    await expect(s.writer.pull({ strategy: 'ff-only' })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD', details: { reason: 'ff-only' } });
    expect(git(s.dir, ['rev-parse', 'HEAD'])).toBe(mine.oid);
    expect(porcelain(s.dir)).toBe('');
  });

  it('a merge that conflicts stops with the merge in progress, as git pull --no-rebase does (F57)', async () => {
    const s = await setup();
    const o = s.other();
    writeFiles(o, { 'docs/guides/deploy.md': 'theirs\n' });
    git(o, ['commit', '-qam', 'theirs']);
    git(o, ['push', '-q']);
    writeFiles(s.dir, { 'docs/guides/deploy.md': 'mine\n' });
    await s.writer.stage(['docs/guides/deploy.md' as RelPath]);
    const mine = await s.writer.commit({ message: 'Mine' });
    const r = await s.writer.pull({ strategy: 'merge' });
    expect(r).toMatchObject({ strategy: 'merge', outcome: 'conflicts', head: mine.oid, conflicts: [{ path: 'docs/guides/deploy.md', kind: 'both-modified' }] });
    expect(porcelain(s.dir)).toBe('UU docs/guides/deploy.md');
    // git pull names the fetched commit by its id in the markers, and leaves MERGE_MODE empty.
    const theirsOid = git(o, ['rev-parse', 'HEAD']);
    expect(readFileSync(nodePath.join(s.dir, 'docs/guides/deploy.md'), 'utf8')).toBe(`<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> ${theirsOid}\n`);
    expect(readFileSync(nodePath.join(s.dir, '.git/MERGE_MODE'), 'utf8')).toBe('');
    expect(readFileSync(nodePath.join(s.dir, '.git/MERGE_MSG'), 'utf8')).toBe(`Merge branch 'main' of ${s.url}\n\n# Conflicts:\n#\tdocs/guides/deploy.md\n`);
    await expect(s.writer.pull({ strategy: 'merge' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await s.writer.resolveConflict('docs/guides/deploy.md' as RelPath, { take: 'theirs' });
    const done = await s.writer.continueOperation();
    expect(git(s.dir, ['rev-parse', 'HEAD^1', 'HEAD^2'])).toBe(`${mine.oid}\n${git(o, ['rev-parse', 'HEAD'])}`);
    expect(git(s.dir, ['cat-file', 'commit', 'HEAD']).endsWith(`\n\nMerge branch 'main' of ${s.url}`)).toBe(true);
    expect(done?.oid).toBe(git(s.dir, ['rev-parse', 'HEAD']));
    expect(porcelain(s.dir)).toBe('');
    expect(gitTry(s.dir, ['fsck', '--strict']).status).toBe(0);
  });
});

/**
 * A file of the user's at a path where the index says no file is checked out: outside the checkout rule (the entry is
 * marked as left out, skip-worktree, or there is none), or inside it under a marked entry (the rule took in a kind of
 * file an earlier clone left out; a file the clone left out for its size). The status does not show such a file, so a
 * git write must not change or remove it unless it looked at it itself (P2 and P3 of the review of the follow-up
 * commits).
 */
describe('a file of the user where the index says none is checked out', () => {
  const wider = (p: RelPath) => docs(p) || p.endsWith('.ts');
  const widerWriter = (s: Awaited<ReturnType<typeof setup>>) => makeWriter(s.fs, s.http, s.url, () => new Date('2026-12-14T12:00:00Z'), wider);
  const read = (dir: string, p: string) => (existsSync(nodePath.join(dir, p)) ? readFileSync(nodePath.join(dir, p), 'utf8') : null);
  const merging = (dir: string) => existsSync(nodePath.join(dir, '.git', 'MERGE_HEAD'));
  /** A copy of the web clone for real git to try the same thing in. */
  const twin = (s: { root: string; dir: string }, name: string) => {
    const d = nodePath.join(s.root, name);
    cpSync(s.dir, d, { recursive: true });
    return d;
  };
  /** Another person's branch `docs/other`, pushed and fetched, and a commit of our own so that a merge is a real one. */
  async function diverge(s: Awaited<ReturnType<typeof setup>>, theirs: (o: string) => void): Promise<void> {
    const o = s.other();
    git(o, ['switch', '-q', '-c', 'docs/other']);
    theirs(o);
    git(o, ['add', '-A']);
    git(o, ['commit', '-qm', 'other']);
    git(o, ['push', '-q', '-u', 'origin', 'docs/other']);
    await s.writer.fetch();
    writeFiles(s.dir, { 'README.md': '# Platform\n\nmine\n' });
    await s.writer.stage(['README.md' as RelPath]);
    await s.writer.commit({ message: 'mine' });
  }

  it('a merge and cancelling it leave a file outside the checkout alone, where git refuses the merge (P2)', async () => {
    // Regression: the merge's check skipped a path outside the checkout rule, and its removal did not ask the rule:
    // the user's file where the merge removes one was deleted, and cancelling deleted the one where the merge added one.
    const s = await setup();
    await diverge(s, (o) => {
      git(o, ['rm', '-q', 'src/main.ts']);
      writeFiles(o, { 'src/new.ts': 'incoming new\n', 'docs/guides/setup.md': '# Setup\n\nmore\n' });
    });
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('S src/deep/a/b.ts\nS src/main.ts');
    writeFiles(s.dir, { 'src/main.ts': 'MY OWN main\n', 'src/new.ts': 'MY OWN new\n' });
    const mine = () => ({ main: read(s.dir, 'src/main.ts'), new: read(s.dir, 'src/new.ts') });
    // Real git, on a copy: it refuses the merge and keeps both files.
    const t = twin(s, 'twin-merge');
    const real = gitTry(t, ['merge', '--no-ff', '--no-commit', 'origin/docs/other']);
    expect(real.status).not.toBe(0);
    expect(real.stderr).toContain('src/main.ts');
    expect(real.stderr).toContain('src/new.ts');
    expect({ main: read(t, 'src/main.ts'), new: read(t, 'src/new.ts') }).toEqual({ main: 'MY OWN main\n', new: 'MY OWN new\n' });
    // The web engine merges, since it writes nothing outside the checkout: the files stay as they are.
    expect(await s.writer.merge('origin/docs/other')).toMatchObject({ outcome: 'merged', conflicts: [] });
    expect(mine()).toEqual({ main: 'MY OWN main\n', new: 'MY OWN new\n' });
    expect(read(s.dir, 'docs/guides/setup.md')).toBe('# Setup\n\nmore\n');
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('S src/deep/a/b.ts\nS src/new.ts');
    await s.writer.abortOperation();
    expect(merging(s.dir)).toBe(false);
    expect(mine()).toEqual({ main: 'MY OWN main\n', new: 'MY OWN new\n' });
    expect(read(s.dir, 'docs/guides/setup.md')).toBe('# Setup\n');
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('S src/deep/a/b.ts\nS src/main.ts');
    expect(gitTry(s.dir, ['fsck', '--strict']).status).toBe(0);
  });

  // Reachable with today's checkout rule (P5 of the review of the follow-up commits): the clone leaves out a picture
  // that alone is over the pack limit, so its entry is marked although the rule takes its path. A smaller picture the
  // user puts there under the same name is their own file.
  it.each(['removes', 'changes'] as const)(
    "a picture the clone left out for its size: a switch to a branch that %s it keeps the user's own (P5)",
    async (how) => {
      let seed = 0x2545f491;
      const big = new Uint8Array(300_000).map(() => ((seed ^= seed << 13), (seed ^= seed >>> 17), (seed ^= seed << 5), seed & 0xff));
      const s = await setup({ files: { 'README.md': '# Platform\n', 'docs/guides/setup.md': '# Setup\n', 'docs/big.png': big }, maxPackBytes: 100_000 });
      expect(docs('docs/big.png' as RelPath)).toBe(true);
      expect(git(s.dir, ['ls-files', '-t', 'docs/big.png'])).toBe('S docs/big.png');
      const o = s.other();
      git(o, ['switch', '-q', '-c', 'docs/other']);
      if (how === 'removes') git(o, ['rm', '-q', 'docs/big.png']);
      else writeFiles(o, { 'docs/big.png': 'their small picture\n' });
      git(o, ['add', '-A']);
      git(o, ['commit', '-qm', 'other']);
      git(o, ['push', '-q', '-u', 'origin', 'docs/other']);
      await s.writer.fetch();
      writeFiles(s.dir, { 'docs/big.png': 'MY OWN picture\n' });
      // Real git refuses the switch.
      expect(gitTry(twin(s, 'twin-size'), ['switch', '-q', 'docs/other']).stderr).toContain('would be overwritten by checkout');
      for (const localChanges of ['fail', 'carry'] as const)
        await expect(s.writer.checkout('origin/docs/other', { localChanges })).rejects.toMatchObject({
          code: 'DIRTY_WORKTREE',
          details: { paths: ['docs/big.png'] },
        });
      expect(read(s.dir, 'docs/big.png')).toBe('MY OWN picture\n');
      expect(git(s.dir, ['log', '-1', '--format=%s'])).toBe('first');
      // Left open (apps/web/README.md, TODO): the changes list does not show the file, so the refusal's "commit them or
      // undo them" has nothing to act on; deleting or renaming the file is the way out.
      expect(await webStatus({ fs: s.fs, dir: '/', execBit: false })).toEqual([]);
    },
  );

  // The same place with a folder of the user's in it: no file is there for the check to compare, and the removal met
  // the folder and failed with the file system's error. git refuses ("would lose untracked files in them").
  it('a folder of the user where the clone left a picture out: a switch that removes the picture says it is in the way (P5)', async () => {
    let seed = 0x2545f491;
    const big = new Uint8Array(300_000).map(() => ((seed ^= seed << 13), (seed ^= seed >>> 17), (seed ^= seed << 5), seed & 0xff));
    const s = await setup({ files: { 'README.md': '# Platform\n', 'docs/guides/setup.md': '# Setup\n', 'docs/big.png': big }, maxPackBytes: 100_000 });
    const o = s.other();
    git(o, ['switch', '-q', '-c', 'docs/other']);
    git(o, ['rm', '-q', 'docs/big.png']);
    git(o, ['commit', '-qm', 'other']);
    git(o, ['push', '-q', '-u', 'origin', 'docs/other']);
    await s.writer.fetch();
    writeFiles(s.dir, { 'docs/big.png/mine.md': '# Mine\n' });
    expect(gitTry(twin(s, 'twin-folder'), ['switch', '-q', 'docs/other']).stderr).toContain('would lose untracked files in them');
    for (const localChanges of ['fail', 'carry'] as const)
      await expect(s.writer.checkout('origin/docs/other', { localChanges })).rejects.toMatchObject({
        code: 'DIRTY_WORKTREE',
        details: { paths: ['docs/big.png'], reason: 'in-the-way' },
      });
    expect(read(s.dir, 'docs/big.png/mine.md')).toBe('# Mine\n');
    expect(git(s.dir, ['log', '-1', '--format=%s'])).toBe('first');
    expect(git(s.dir, ['ls-files', '-t', 'docs/big.png'])).toBe('S docs/big.png');
  });

  it('refuses a merge where a file outside the checkout stands where an incoming page needs a folder (P2)', async () => {
    // The merge removes `notes` (outside the checkout: not looked at, and no longer removed) and brings `notes/intro.md`.
    // A file of the user's named `notes` is in the way then, which is found before anything changes.
    const s = await setup({ files: { 'README.md': '# Platform\n', notes: 'plain notes\n', 'docs/guides/setup.md': '# Setup\n' } });
    await diverge(s, (o) => {
      git(o, ['rm', '-q', 'notes']);
      writeFiles(o, { 'notes/intro.md': '# Notes\n' });
    });
    expect(git(s.dir, ['ls-files', '-t', 'notes'])).toBe('S notes');
    writeFiles(s.dir, { notes: 'MY OWN notes\n' });
    const t = twin(s, 'twin-in-the-way');
    expect(gitTry(t, ['merge', '--no-ff', '--no-commit', 'origin/docs/other']).status).not.toBe(0);
    expect(read(t, 'notes')).toBe('MY OWN notes\n');
    await expect(s.writer.merge('origin/docs/other')).rejects.toMatchObject({
      code: 'DIRTY_WORKTREE',
      details: { paths: ['notes'], reason: 'in-the-way' },
    });
    expect(read(s.dir, 'notes')).toBe('MY OWN notes\n');
    expect(merging(s.dir)).toBe(false);
    expect(porcelain(s.dir)).toBe('');
    // Without the file the merge goes through, and the page comes.
    rmSync(nodePath.join(s.dir, 'notes'));
    expect(await s.writer.merge('origin/docs/other')).toMatchObject({ outcome: 'merged' });
    expect(read(s.dir, 'notes/intro.md')).toBe('# Notes\n');
  });

  it('refuses a merge that would change or remove a file made where an entry is marked as left out (P3)', async () => {
    // The rule takes `.ts` files in now; the clone left them out, so their entries are marked. The merge writes by the
    // rule, so its check must look at the files whatever the mark says (`requireCleanFor`).
    const s = await setup();
    const w = widerWriter(s);
    await diverge(s, (o) => {
      git(o, ['rm', '-q', 'src/main.ts']);
      writeFiles(o, { 'src/deep/a/b.ts': 'incoming b\n' });
    });
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('S src/deep/a/b.ts\nS src/main.ts');
    writeFiles(s.dir, { 'src/main.ts': 'MY OWN main\n', 'src/deep/a/b.ts': 'MY OWN b\n' });
    expect(porcelain(s.dir)).toBe('');
    const t = twin(s, 'twin-marked');
    expect(gitTry(t, ['merge', '--no-ff', '--no-commit', 'origin/docs/other']).status).not.toBe(0);
    await expect(w.merge('origin/docs/other')).rejects.toMatchObject({
      code: 'DIRTY_WORKTREE',
      details: { paths: ['src/deep/a/b.ts', 'src/main.ts'] },
    });
    expect({ main: read(s.dir, 'src/main.ts'), b: read(s.dir, 'src/deep/a/b.ts') }).toEqual({ main: 'MY OWN main\n', b: 'MY OWN b\n' });
    expect(merging(s.dir)).toBe(false);
    // No file there: nothing of the user's to lose, and the merge checks the incoming file out.
    rmSync(nodePath.join(s.dir, 'src'), { recursive: true });
    expect(await w.merge('origin/docs/other')).toMatchObject({ outcome: 'merged' });
    expect({ main: read(s.dir, 'src/main.ts'), b: read(s.dir, 'src/deep/a/b.ts') }).toEqual({ main: null, b: 'incoming b\n' });
  });

  it('refuses to cancel a merge over a file made where the merge left a marked entry (P3)', async () => {
    // The merge adds `src/new.ts` outside the checkout: an entry marked as left out, no file. Then the rule takes
    // `.ts` files in (a newer app while the merge waits), and the user made a file there: cancelling would remove it
    // by the rule, so its check must look at the file whatever the mark says.
    const s = await setup();
    await diverge(s, (o) => writeFiles(o, { 'src/new.ts': 'incoming new\n', 'docs/guides/setup.md': '# Setup\n\nmore\n' }));
    expect(await s.writer.merge('origin/docs/other')).toMatchObject({ outcome: 'merged' });
    expect(git(s.dir, ['ls-files', '-t', 'src/new.ts'])).toBe('S src/new.ts');
    writeFiles(s.dir, { 'src/new.ts': 'MY OWN new\n' });
    const w = widerWriter(s);
    await expect(w.abortOperation()).rejects.toMatchObject({
      code: 'DIRTY_WORKTREE',
      details: { paths: ['src/new.ts'], reason: 'edited-in-merge' },
    });
    expect(read(s.dir, 'src/new.ts')).toBe('MY OWN new\n');
    expect(merging(s.dir)).toBe(true);
    expect(read(s.dir, 'docs/guides/setup.md')).toBe('# Setup\n\nmore\n');
    // Without the file the merge is cancelled.
    rmSync(nodePath.join(s.dir, 'src', 'new.ts'));
    await w.abortOperation();
    expect(merging(s.dir)).toBe(false);
    expect(read(s.dir, 'docs/guides/setup.md')).toBe('# Setup\n');
  });

  it('setting changes aside neither takes nor removes a file where an entry is marked as left out (P2)', async () => {
    // An entry marked as left out that HEAD does not have (set up with git here; in the app, what putting a set-aside
    // new file outside the checkout back leaves). Setting changes aside does not read the file there, and removed it.
    const s = await setup();
    const oid = git(s.dir, ['hash-object', '-w', '--stdin'], { input: 'staged, not checked out\n' });
    git(s.dir, ['update-index', '--add', '--cacheinfo', `100644,${oid},src/mine.ts`]);
    git(s.dir, ['update-index', '--skip-worktree', 'src/mine.ts']);
    writeFiles(s.dir, { 'src/mine.ts': 'MY OWN mine\n', 'docs/guides/setup.md': '# Setup\n\nedited\n' });
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('S src/deep/a/b.ts\nS src/main.ts\nS src/mine.ts');
    const entry = await s.writer.stashPush('aside', { includeUntracked: true });
    expect(entry).not.toBeNull();
    expect(read(s.dir, 'docs/guides/setup.md')).toBe('# Setup\n');
    expect(read(s.dir, 'src/mine.ts')).toBe('MY OWN mine\n');
    // What was set aside is the staged version, which the file was never looked at for.
    expect(git(s.dir, ['show', `${entry!.oid}:src/mine.ts`])).toBe('staged, not checked out');
    expect(git(s.dir, ['ls-files', '-t', 'src'])).toBe('S src/deep/a/b.ts\nS src/main.ts');

    // The same inside the checkout (the rule took `.ts` files in): a marked entry with a staged change. HEAD's version
    // is not written over a file that was not read.
    const w = widerWriter(s);
    writeFiles(s.dir, { 'src/main.ts': 'my own, staged\n' });
    await w.stage(['src/main.ts' as RelPath]);
    expect(git(s.dir, ['ls-files', '-t', 'src/main.ts'])).toBe('S src/main.ts');
    writeFiles(s.dir, { 'src/main.ts': 'my own, edited again\n' });
    const second = await w.stashPush('again', { includeUntracked: true });
    expect(read(s.dir, 'src/main.ts')).toBe('my own, edited again\n');
    expect(git(s.dir, ['show', `${second!.oid}:src/main.ts`])).toBe('my own, staged');
    expect(git(s.dir, ['rev-parse', ':src/main.ts'])).toBe(git(s.dir, ['rev-parse', 'HEAD:src/main.ts']));
    // Putting it back would write the set-aside version over that file: refused, the file and the entry are kept.
    await expect(w.stashApply(second!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['src/main.ts'] } });
    expect(read(s.dir, 'src/main.ts')).toBe('my own, edited again\n');
    rmSync(nodePath.join(s.dir, 'src', 'main.ts'));
    await w.stashApply(second!.oid);
    expect(read(s.dir, 'src/main.ts')).toBe('my own, staged\n');
    expect(gitTry(s.dir, ['fsck', '--strict']).status).toBe(0);
  });
});
