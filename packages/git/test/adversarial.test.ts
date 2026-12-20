/**
 * Adversarial integration tests (review pass): FR-GIT-11..15 safety and correctness against real git. Each test
 * names the scenario it guards; most were written to reproduce a bug before it was fixed.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProcessRunner } from '@gitedit/platform';
import { INDEX_REV, WORKTREE_REV, type CommitInfo } from '../src/index';
import { createTestRunner, git, gitTry, initRepo, isWindows, makeEngine, tempDir, writeFiles } from './helpers/node';
import { open, dec, read, collect, waitFor, interposingRunner, useRepoCleanup } from './helpers/adversarial';

useRepoCleanup();

describe('paths that are not canonical RelPaths are refused (FR-GIT-11 safety)', () => {
  const bad = [
    '..\\outside.md',
    'docs\\..\\..\\outside.md',
    'C:/Windows/win.ini',
    'C:\\x.md',
    '\\\\server\\share\\x.md',
    '.git/hooks/pre-commit',
    '.GIT/config',
    'sub/.git/config',
    './a.md',
    'a.md/',
    'docs//a.md',
  ];

  it.each(bad)('refuses %s in every path-taking call', async (p) => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    for (const call of [
      () => repo.stage([p]),
      () => repo.unstage([p]),
      () => repo.discard([p]),
      () => repo.status({ pathspec: [p] }),
      () => repo.readBlob('HEAD', p),
      () => repo.move('a.md', p),
      () => repo.move(p, 'b.md'),
      () => repo.resolve(p, { content: new TextEncoder().encode('#!/bin/sh\nexit 0\n') }),
      () => repo.restore!([p], { source: 'HEAD' }),
      () => repo.diffTrees('HEAD', WORKTREE_REV, { pathspec: [p] }),
      () => collect(repo.log({ paths: [p] })),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'INVALID_PATH' });
    }
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('a\n');
    expect(existsSync(nodePath.join(dir, '.git', 'hooks', 'pre-commit'))).toBe(false);
  });
});

describe('Unicode normalization (RelPaths are NFC, names on disk may be NFD)', () => {
  it('stages, discards, reads and follows a file whose name git stores in NFD', async () => {
    const nfd = 'docs/cafe\u0301 notes.md';
    const nfc = nfd.normalize('NFC');
    expect(nfc).not.toBe(nfd);
    const dir = initRepo({ [nfd]: 'v1\n' });
    expect(git(dir, ['-c', 'core.quotePath=false', 'ls-files']).split('\n')).toContain(nfd);
    const { repo } = await open(dir);
    writeFiles(dir, { [nfd]: 'v2\n' });
    const st = await repo.status();
    expect(st.map((e) => e.path)).toEqual([nfc]);

    await repo.stage([nfc]);
    expect((await repo.status())[0]).toMatchObject({ path: nfc, index: 'modified', worktree: 'unmodified' });
    expect(dec((await repo.readBlob(INDEX_REV, nfc)).bytes)).toBe('v2\n');
    expect(dec((await repo.readBlob('HEAD', nfc)).bytes)).toBe('v1\n');
    expect((await repo.status({ pathspec: [nfc] })).map((e) => e.path)).toEqual([nfc]);
    expect((await repo.diffTrees('HEAD', INDEX_REV, { pathspec: [nfc] })).map((c) => c.path)).toEqual([nfc]);
    expect((await collect(repo.log({ paths: [nfc] }))).length).toBe(1);

    await repo.unstage([nfc]);
    expect((await repo.status())[0]).toMatchObject({ index: 'unmodified', worktree: 'modified' });
    await repo.discard([nfc]);
    expect(await repo.status()).toEqual([]);
    expect(readFileSync(nodePath.join(dir, ...nfd.split('/')), 'utf8')).toBe('v1\n');
    expect((await collect(repo.log({ paths: [nfc], follow: true }))).map((c) => c.pathAtCommit)).toEqual([nfc]);
    expect((await repo.blame!('HEAD', nfc))[0]).toMatchObject({ startLine: 1, lineCount: 1 });
    writeFiles(dir, { [nfd]: 'scratch\n' });
    await repo.restore!([nfc], { source: 'HEAD' });
    expect(readFileSync(nodePath.join(dir, ...nfd.split('/')), 'utf8')).toBe('v1\n');
    writeFiles(dir, { [nfd]: 'v3\n' });
    await repo.commit({ message: 'only this page', only: [nfc] });
    expect(git(dir, ['-c', 'core.quotePath=false', 'show', '--format=', '--name-only', 'HEAD'])).toBe(nfd);
  });

  it('finds mixed spellings (NFD folder, NFC file) and folder prefixes', async () => {
    const folder = 'docs/Grü̈̈n'.normalize('NFD'); // decomposed folder name
    const file = `${folder}/séance.md`; // NFC file name inside it
    const rel = file.normalize('NFC');
    const dir = initRepo({ [file]: 'one\n' });
    const { repo } = await open(dir);
    expect((await collect(repo.listTree('HEAD', folder.normalize('NFC')))).map((e) => e.path)).toEqual([rel]);
    expect((await collect(repo.indexEntries(folder.normalize('NFC')))).map((e) => e.path)).toEqual([rel]);
    writeFiles(dir, { [file]: 'two\n' });
    await repo.stage([rel]);
    expect(await repo.status()).toEqual([expect.objectContaining({ path: rel, index: 'modified' })]);
    expect(dec((await repo.readBlob('HEAD', rel)).bytes)).toBe('one\n');
    await repo.commit({ message: 'mixed', only: [rel] });
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('mixed');
  });
});

describe('porcelain v2 against real git', () => {
  it('reports AA, UU, DU, UD conflicts and their stages', async () => {
    const dir = initRepo({ 'both-mod.md': 'base\n', 'del-us.md': 'base\n', 'del-them.md': 'base\n', 'keep.md': 'k\n' });
    git(dir, ['checkout', '-q', '-b', 'theirs']);
    writeFiles(dir, { 'both-mod.md': 'theirs\n', 'both-add.md': 'theirs add\n', 'del-us.md': 'theirs edit\n' });
    rmSync(nodePath.join(dir, 'del-them.md'));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'theirs']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'both-mod.md': 'ours\n', 'both-add.md': 'ours add\n', 'del-them.md': 'ours edit\n' });
    rmSync(nodePath.join(dir, 'del-us.md'));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'ours']);
    expect(gitTry(dir, ['merge', 'theirs']).status).not.toBe(0);
    const { repo } = await open(dir);
    const st = Object.fromEntries((await repo.status()).map((e) => [e.path, e]));
    expect(st['both-mod.md']).toMatchObject({ kind: 'unmerged', conflict: 'both-modified' });
    expect(st['both-add.md']).toMatchObject({ kind: 'unmerged', conflict: 'both-added' });
    expect(st['del-us.md']).toMatchObject({ kind: 'unmerged', conflict: 'deleted-by-us' });
    expect(st['del-them.md']).toMatchObject({ kind: 'unmerged', conflict: 'deleted-by-them' });
    const cs = Object.fromEntries((await repo.conflicts()).map((c) => [c.path, c]));
    expect(Object.keys(cs).sort()).toEqual(['both-add.md', 'both-mod.md', 'del-them.md', 'del-us.md']);
    expect(cs['both-add.md']).toMatchObject({ kind: 'both-added', oursLabel: 'main', theirsLabel: 'theirs' });
    expect(cs['both-add.md']!.base).toBeUndefined();
    expect(cs['del-us.md']!.ours).toBeUndefined();
    expect(cs['del-them.md']!.theirs).toBeUndefined();
    // the working-tree diff lists every conflicted file once
    const d = await repo.diffTrees(INDEX_REV, WORKTREE_REV);
    const paths = d.map((c) => c.path);
    expect(new Set(paths).size).toBe(paths.length);
    // resolving keeps the right content
    await repo.resolve('both-mod.md', { take: 'theirs' });
    await repo.resolve('del-them.md', { take: 'ours' });
    await repo.resolve('del-us.md', { take: 'ours' });
    await repo.resolve('both-add.md', { content: new TextEncoder().encode('merged add\n') });
    expect(read(dir, 'both-mod.md')).toBe('theirs\n');
    expect(read(dir, 'del-them.md')).toBe('ours edit\n');
    expect(existsSync(nodePath.join(dir, 'del-us.md'))).toBe(false);
    expect(await repo.conflicts()).toEqual([]);
    const r = await repo.continueOperation();
    expect(r?.oid).toBe(git(dir, ['rev-parse', 'HEAD']));
  });

  it('parses staged renames with spaces, submodules and type changes', async () => {
    const sub = initRepo({ 's.md': 's\n' });
    const dir = initRepo({ 'old name with  spaces.md': 'one\ntwo\nthree\nfour\n' });
    git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.replace(/\\/g, '/'), 'vendor/sub']);
    git(dir, ['commit', '-qm', 'add submodule']);
    git(dir, ['mv', 'old name with  spaces.md', 'new  name - x.md']);
    writeFiles(nodePath.join(dir, 'vendor', 'sub'), { 's.md': 'changed in submodule\n' });
    const { repo } = await open(dir);
    const st = Object.fromEntries((await repo.status()).map((e) => [e.path, e]));
    expect(st['new  name - x.md']).toMatchObject({ index: 'renamed', origPath: 'old name with  spaces.md', score: 100 });
    expect(st['vendor/sub']).toMatchObject({ kind: 'tracked', submodule: true, worktree: 'modified' });
    expect(st['vendor/sub']?.submoduleChanges).toEqual({ commit: false, modified: true, untracked: false });
    // A commit inside the submodule: status names the commit it has checked out now (git status does not).
    const subDir = nodePath.join(dir, 'vendor', 'sub');
    git(subDir, ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'in submodule']);
    const moved = (await repo.status({ pathspec: ['vendor/sub'] }))[0];
    expect(moved?.submoduleChanges).toEqual({ commit: true, modified: false, untracked: false, worktreeOid: git(subDir, ['rev-parse', 'HEAD']) });
  });
});

describe('log parsing with hostile messages (FR-GIT-08)', () => {
  it('keeps multi-line bodies, record separators and leading dashes in messages intact', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const messages = [
      'subject one\n\nbody line 1\n\nbody line 3\n',
      'record \x1e separator\n\nbody with \x1e and \x1f bytes\n\x1e' + 'f'.repeat(40) + '\n',
      '--all\n\n-n 1\n',
      'multi\nline\nsubject\n\nbody\n',
    ];
    messages.forEach((m, i) => {
      writeFiles(dir, { 'a.md': `v${i}\n` });
      git(dir, ['commit', '-q', '-a', '--cleanup=verbatim', '-F', '-'], { input: m });
    });
    const { repo } = await open(dir);
    const log: CommitInfo[] = await collect(repo.log({ nameStatus: true }));
    expect(log).toHaveLength(5);
    expect(log.map((c) => c.oid)).toEqual(git(dir, ['rev-list', 'HEAD']).split('\n'));
    expect(log[0]!.subject).toBe('multi line subject');
    expect(log[0]!.body).toBe('body');
    expect(log[1]!.subject).toBe('--all');
    expect(log[2]!.subject).toBe('record \x1e separator');
    expect(log[2]!.body).toBe('body with \x1e and \x1f bytes\n\x1e' + 'f'.repeat(40));
    expect(log[2]!.changes).toEqual([{ status: 'M', path: 'a.md' }]);
    expect(log[3]!.body).toBe('body line 1\n\nbody line 3');
    const page = await repo.logPage!({ limit: 2 });
    expect(page.items.map((c) => c.oid)).toEqual(log.slice(0, 2).map((c) => c.oid));
  });
});

describe('operations started outside GitEdit (FR-GIT-14)', () => {
  it('detects a bisect, blocks switching branches and resets it on abort', async () => {
    const dir = initRepo({ 'a.md': '0\n' });
    for (let i = 1; i <= 4; i++) {
      writeFiles(dir, { 'a.md': `${i}\n` });
      git(dir, ['commit', '-qam', `c${i}`]);
    }
    git(dir, ['branch', 'other']);
    git(dir, ['bisect', 'start']);
    git(dir, ['bisect', 'bad']);
    git(dir, ['bisect', 'good', 'HEAD~4']);
    const { repo } = await open(dir);
    expect((await repo.operation())?.kind).toBe('bisect');
    expect((await repo.snapshot()).operation?.kind).toBe('bisect');
    await expect(repo.checkout('other', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.merge('other')).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.continueOperation()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await repo.abortOperation();
    expect(await repo.operation()).toBeNull();
    expect((await repo.snapshot()).head.branch).toBe('main');
  });

  it('detects an interactive rebase stopped at "edit", labels the sides and continues it', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    git(dir, ['checkout', '-q', '-b', 'topic']);
    writeFiles(dir, { 'b.md': 'b1\n' });
    git(dir, ['commit', '-qam', 't1']);
    writeFiles(dir, { 'b.md': 'b2\n' });
    git(dir, ['commit', '-qam', 't2']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'a on main\n' });
    git(dir, ['commit', '-qam', 'm1']);
    git(dir, ['checkout', '-q', 'topic']);
    git(dir, ['rebase', '-q', '-i', 'main'], { env: { GIT_SEQUENCE_EDITOR: 'sed -i -e "1s/^pick/edit/"' } });
    const { repo } = await open(dir);
    const op = await repo.operation();
    expect(op).toMatchObject({ kind: 'rebase', oursLabel: 'main', theirsLabel: 'topic', step: { current: 1, total: 2 }, startedByGitEdit: false });
    for (const blocked of [
      () => repo.checkout('main', { localChanges: 'carry' }),
      () => repo.merge('main'),
      () => repo.stashPush('x'),
      () => repo.pull({ strategy: 'merge' }),
    ]) {
      await expect(blocked()).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    }
    expect(await repo.continueOperation()).not.toBeNull();
    expect(await repo.operation()).toBeNull();
    expect((await repo.snapshot()).head.branch).toBe('topic');
    expect(git(dir, ['log', '--format=%s', 'main..topic']).split('\n')).toEqual(['t2', 't1']);
  });

  it('labels a merge started in a linked worktree only there', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const wt = nodePath.join(tempDir(), 'wt');
    git(dir, ['worktree', 'add', '-q', '-b', 'feature', wt]);
    writeFiles(wt, { 'a.md': 'feature\n' });
    git(wt, ['commit', '-qam', 'feature']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main']);
    expect(gitTry(wt, ['merge', 'main']).status).not.toBe(0);
    const { repo } = await open(wt);
    const { repo: main } = await open(dir);
    expect(await repo.operation()).toMatchObject({ kind: 'merge', oursLabel: 'feature', theirsLabel: 'main' });
    expect(await main.operation()).toBeNull();
    await expect(repo.checkout('main', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await repo.resolve('a.md', { take: 'ours' });
    const r = await repo.continueOperation();
    expect(r?.branch).toBe('feature');
    expect(git(wt, ['rev-parse', 'HEAD^2'])).toBe(git(dir, ['rev-parse', 'main']));
  });
});

describe('stashes by sha (never someone else’s)', () => {
  it('puts back another tool’s stash pushed between listing and dropping, with its message and content', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    let pushed = false;
    const runner = interposingRunner(
      (args) => args.includes('stash') && args.includes('drop'),
      () => {
        if (pushed) return;
        pushed = true;
        writeFiles(dir, { 'b.md': 'other tool\n' });
        git(dir, ['stash', 'push', '-q', '-m', 'someone else', '--', 'b.md']);
      },
    );
    const { repo } = await open(dir, { runner });
    writeFiles(dir, { 'a.md': 'mine\n' });
    const mine = await repo.stashPush('my work');
    await repo.stashPop(mine!.oid);
    expect(read(dir, 'a.md')).toBe('mine\n');
    const left = await repo.stashes();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ message: 'someone else', branch: 'main' });
    expect(left.some((s) => s.oid === mine!.oid)).toBe(false);
    git(dir, ['checkout', '--', '.']);
    git(dir, ['stash', 'pop', '-q']);
    expect(read(dir, 'b.md')).toBe('other tool\n');
  });
});

describe('checkout with local changes (FR-GIT-04)', () => {
  it('carry refuses conflicting changes without touching them; stash sets them aside and keeps them on conflict', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['checkout', '-q', '-b', 'other']);
    writeFiles(dir, { 'a.md': 'other\n' });
    git(dir, ['commit', '-qam', 'other']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'local\n', 'new.md': 'untracked\n' });
    await expect(repo.checkout('other', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    await expect(repo.checkout('other', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    expect(read(dir, 'a.md')).toBe('local\n');
    expect((await repo.snapshot()).head.branch).toBe('main');
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect(r.branch).toBe('other');
    expect(read(dir, 'a.md')).toBe('other\n');
    expect(r.stash?.message).toMatch(/^GitEdit: Changes set aside on main before switching to other \[[0-9a-f]+\]$/);
    await expect(repo.stashPop(r.stash!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect((await repo.stashes()).map((s) => s.oid)).toContain(r.stash!.oid);
  });

  it('puts back a page renamed in GitEdit, a new page saved under its old name and the other edits', async () => {
    // Regression: git saves the new page under the old name both as a tracked change (it is in HEAD and has no index
    // entry) and as a new file; the set-aside's reset writes HEAD's page back. The check that no set-aside new file
    // exists again then always refused to put the changes back (DIRTY_WORKTREE), on every return to the branch.
    const dir = initRepo({ 'guide.md': '# Guide\n', 'a.md': 'a\n', 'docs/old.md': 'old\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    await repo.move('guide.md', 'handbook.md');
    await repo.move('docs/old.md', 'docs/new.md');
    writeFiles(dir, { 'guide.md': '# A new guide page\n', 'docs/old.md': 'another new page\n', 'a.md': 'edited\n', 'notes.md': 'notes\n' });
    const paths = ['guide.md', 'handbook.md', 'docs/old.md', 'docs/new.md', 'a.md', 'notes.md'];
    const state = () => [...paths.map((p) => (existsSync(nodePath.join(dir, p)) ? read(dir, p) : '<missing>')), git(dir, ['status', '--porcelain'])];
    const before = state();
    const r = await repo.checkout('other', { localChanges: 'stash' });
    expect(git(dir, ['status', '--porcelain'])).toBe('');
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashApply(r.stash!.oid);
    expect(state()).toEqual(before);
    await repo.stashDrop(r.stash!.oid);
    expect(git(dir, ['stash', 'list'])).toBe('');
  });

  it.skipIf(!isWindows)('puts back a renamed page and a new page saved under its old name in another letter case', async () => {
    // Regression: GitEdit names a new page from its title in lower case (faq.md). On a case-insensitive volume git saves
    // it in the entry's working-tree commit under HEAD's spelling (FAQ.md) and as a new file under its own; the two were
    // compared by exact path, so the apply was refused (DIRTY_WORKTREE) on every return to the branch.
    const dir = initRepo({ 'FAQ.md': '# FAQ\n', 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    await repo.move('FAQ.md', 'questions.md');
    writeFiles(dir, { 'faq.md': '# A new FAQ page\n', 'a.md': 'edited\n' });
    const state = () => [
      readdirSync(dir).filter((n) => n !== '.git'),
      ...['faq.md', 'questions.md', 'a.md'].map((p) => read(dir, p)),
      git(dir, ['status', '--porcelain']),
    ];
    const before = state();
    const r = await repo.checkout('other', { localChanges: 'stash' });
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashApply(r.stash!.oid);
    expect(state()).toEqual(before);
  });

  it('still refuses to put back new files over a changed or new file of the same name', async () => {
    const dir = initRepo({ 'guide.md': '# Guide\n', 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    await repo.move('guide.md', 'handbook.md');
    writeFiles(dir, { 'guide.md': '# A new guide page\n', 'notes.md': 'notes\n' });
    const r = await repo.checkout('other', { localChanges: 'stash' });
    await repo.checkout('main', { localChanges: 'fail' });
    writeFiles(dir, { 'guide.md': '# Edited since\n' });
    await expect(repo.stashApply(r.stash!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['guide.md'] } });
    git(dir, ['checkout', '--', 'guide.md']);
    writeFiles(dir, { 'notes.md': 'other notes\n' });
    await expect(repo.stashApply(r.stash!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: ['notes.md'] } });
    expect([read(dir, 'guide.md'), read(dir, 'notes.md'), git(dir, ['status', '--porcelain'])]).toEqual(['# Guide\n', 'other notes\n', '?? notes.md']);
  });
});

describe('pull and push mapping (FR-GIT-03)', () => {
  function remoteSetup() {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    writeFiles(other, { 'b.md': 'remote\n' });
    git(other, ['add', '-A']);
    git(other, ['commit', '-qm', 'remote']);
    git(other, ['push', '-q']);
    writeFiles(dir, { 'c.md': 'local\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'local']);
    return { origin, dir, other };
  }

  it('pull --ff-only on diverged branches fails NON_FAST_FORWARD and changes nothing', async () => {
    const { dir } = remoteSetup();
    const { repo } = await open(dir);
    const before = git(dir, ['rev-parse', 'HEAD']);
    await expect(repo.pull({ strategy: 'ff-only' })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(before);
    expect(await repo.operation()).toBeNull();
  });

  it('maps a pre-receive rejection to REMOTE_REJECTED and a failing pre-push hook to HOOK_FAILED', async () => {
    const { origin, dir } = remoteSetup();
    git(dir, ['pull', '-q', '--no-rebase', '--no-edit']);
    writeFileSync(nodePath.join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho "policy: docs need review"\nexit 1\n', { mode: 0o755 });
    const { repo } = await open(dir);
    const e1 = await repo.push({}).catch((e: unknown) => e);
    expect(e1).toMatchObject({ code: 'REMOTE_REJECTED' });
    expect((e1 as { details: { remoteMessages: string[] } }).details.remoteMessages).toContain('policy: docs need review');
    rmSync(nodePath.join(origin, 'hooks', 'pre-receive'));
    writeFileSync(nodePath.join(dir, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho "lint failed: broken link" >&2\nexit 1\n', { mode: 0o755 });
    const e2 = await repo.push({}).catch((e: unknown) => e);
    expect(e2).toMatchObject({
      code: 'HOOK_FAILED',
      details: expect.objectContaining({ hook: 'pre-push', output: expect.stringContaining('lint failed: broken link') }),
    });
  });
});

describe('cancellation of local writes', () => {
  it('cancels a commit stuck in a slow pre-commit hook and leaves the repository usable', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    writeFileSync(nodePath.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho started >&2\nsleep 30\n', { mode: 0o755 });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    const ac = new AbortController();
    const lines: string[] = [];
    const p = repo.commit({ message: 'slow', signal: ac.signal, onOutput: (l) => lines.push(l) });
    await waitFor(() => lines.includes('started'), 10_000);
    const t = Date.now();
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(Date.now() - t).toBeLessThan(5000);
    // nothing was committed; our own killed git does not leave a stale index.lock behind
    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['initial']);
    expect(existsSync(nodePath.join(dir, '.git', 'index.lock'))).toBe(false);
    rmSync(nodePath.join(dir, '.git', 'hooks', 'pre-commit'));
    await expect(repo.commit({ message: 'after cancel' })).resolves.toMatchObject({ branch: 'main' });
  });
});

describe('line endings (.gitattributes eol and autocrlf)', () => {
  it('discards, restores and resolves with git filters applied', async () => {
    const dir = initRepo({ '.gitattributes': '*.md text eol=crlf\n', 'a.md': 'one\ntwo\n' });
    rmSync(nodePath.join(dir, 'a.md'));
    git(dir, ['checkout', '--', 'a.md']);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('one\r\ntwo\r\n');
    const { repo } = await open(dir);
    expect(await repo.status()).toEqual([]);
    expect(dec((await repo.readBlob('HEAD', 'a.md')).bytes)).toBe('one\ntwo\n');
    expect(dec((await repo.readBlob('HEAD', 'a.md', { filters: true } as never)).bytes)).toBe('one\r\ntwo\r\n');
    writeFiles(dir, { 'a.md': 'changed\r\n' });
    await repo.discard(['a.md']);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('one\r\ntwo\r\n');
    // moves recorded on disk keep a 100 % rename although the working tree has CRLF
    rmSync(nodePath.join(dir, 'a.md'));
    git(dir, ['checkout', '--', 'a.md']);
    mkdirSync(nodePath.join(dir, 'docs'));
    writeFileSync(nodePath.join(dir, 'docs', 'b.md'), readFileSync(nodePath.join(dir, 'a.md')));
    rmSync(nodePath.join(dir, 'a.md'));
    await repo.recordMoves([{ from: 'a.md', to: 'docs/b.md' }]);
    expect(await repo.status()).toEqual([expect.objectContaining({ path: 'docs/b.md', index: 'renamed', worktree: 'unmodified', score: 100 })]);
  });
});

describe('signing failures (FR-GIT-02)', () => {
  it('maps a failing gpg program and a failing ssh signer to SIGNING_FAILED', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const fake = nodePath.join(tempDir(), 'fake-signer.sh');
    writeFileSync(fake, '#!/bin/sh\necho "fake signer: no pinentry available" >&2\nexit 2\n', { mode: 0o755 });
    const fakePath = fake.replace(/\\/g, '/');
    git(dir, ['config', 'gpg.program', fakePath]);
    git(dir, ['config', 'user.signingkey', 'ABCDEF']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    await expect(repo.commit({ message: 'gpg', sign: true })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    git(dir, ['config', 'commit.gpgsign', 'true']);
    await expect(repo.commit({ message: 'gpg via config', sign: 'config' })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    git(dir, ['config', 'gpg.format', 'ssh']);
    git(dir, ['config', 'gpg.ssh.program', fakePath]);
    git(dir, ['config', 'user.signingkey', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOJ2 test']);
    await expect(repo.commit({ message: 'ssh', sign: true })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    git(dir, ['config', '--unset', 'user.signingkey']);
    await expect(repo.commit({ message: 'ssh without key', sign: true })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['initial']);
  });
});

describe('argument injection through names', () => {
  it('handles branch names with quotes and Unicode, rejects option-like and malformed ones', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    for (const name of [...(isWindows ? [] : ['docs/"quoted"']), "it's", 'käse/über', 'a+b=c,d']) {
      await repo.createBranch(name);
      expect((await repo.checkout(name, { localChanges: 'fail' })).branch).toBe(name);
      expect((await repo.snapshot()).head.branch).toBe(name);
    }
    await repo.checkout('main', { localChanges: 'fail' });
    // a branch "plain" blocks "plain/sub" (folder/file clash in refs/)
    await repo.createBranch('plain');
    await expect(repo.createBranch('plain/sub')).rejects.toMatchObject({ code: 'INVALID_REF', details: expect.objectContaining({ conflictsWith: 'plain' }) });
    for (const name of ['-D', '--force', 'a b', 'a\nb', 'a..b', 'x.lock', '@', 'HEAD', 'a\\b', '']) {
      await expect(repo.createBranch(name)).rejects.toMatchObject({ code: 'INVALID_REF' });
    }
    await expect(repo.createBranch('ok', '--orphan')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.deleteBranch('--all')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.merge('--abort')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.push({ branch: '--mirror' })).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.fetch({ remote: '--upload-pack=touch pwned' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(repo.mergeTree('HEAD', '--output=x')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.countCommits('HEAD', '--all')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.blame!('--reverse', 'a.md')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.restore!(['a.md'], { source: '--staged' })).rejects.toMatchObject({ code: 'INVALID_REF' });
    expect(existsSync(nodePath.join(dir, 'pwned'))).toBe(false);
    // paths that look like options, contain quotes, spaces or brackets reach git literally
    const quoted = isWindows ? "q 'x' (y) $HOME `id`.md" : 'q "x" \'y\' $HOME `id`.md'; // Windows file names cannot contain `"`
    writeFiles(dir, { '-n.md': 'x\n', [quoted]: 'q\n', '[abc].md': 'b\n', 'a.md': 'changed\n' });
    await repo.stage(['-n.md', quoted, '[abc].md']);
    const st = Object.fromEntries((await repo.status()).map((e) => [e.path, e.index]));
    expect(st).toEqual({ '-n.md': 'added', [quoted]: 'added', '[abc].md': 'added', 'a.md': 'unmodified' });
    await repo.commit({ message: 'odd names' });
    expect(dec((await repo.readBlob('HEAD', quoted)).bytes)).toBe('q\n');
    expect(dec((await repo.readBlob('HEAD', '-n.md')).bytes)).toBe('x\n');
    expect((await repo.blame!('HEAD', '-n.md'))[0]).toMatchObject({ startLine: 1, lineCount: 1 });
  });
});

describe('branch names the file system cannot store', () => {
  it.runIf(isWindows)('fails fast with INVALID_REF instead of retrying a "lock" (Windows: `"` in a loose ref)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    const t = Date.now();
    await expect(repo.createBranch('docs/"quoted"')).rejects.toMatchObject({ code: 'INVALID_REF', message: expect.stringContaining('file system') });
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('moves never overwrite', () => {
  it('refuses to move an untracked file onto an existing file', async () => {
    const dir = initRepo({ 'kept.md': 'tracked, must survive\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'draft.md': 'untracked draft\n', 'other.md': 'untracked other\n' });
    await expect(repo.move('draft.md', 'kept.md')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    await expect(repo.move('draft.md', 'other.md')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(read(dir, 'kept.md')).toBe('tracked, must survive\n');
    expect(read(dir, 'other.md')).toBe('untracked other\n');
    expect(read(dir, 'draft.md')).toBe('untracked draft\n');
    // tracked sources: git mv refuses as well
    await expect(repo.move('kept.md', 'other.md')).rejects.toBeTruthy();
    expect(read(dir, 'other.md')).toBe('untracked other\n');
  });
});

describe('Windows host paths', () => {
  it.runIf(isWindows)('discovers with backslashes, trailing separators and any drive-letter case; maps watcher paths', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { engine } = makeEngine();
    const back = dir.replace(/\//g, '\\');
    const lowerDrive = back[0]!.toLowerCase() + back.slice(1);
    for (const p of [back, `${back}\\`, lowerDrive, dir.replace(/\\/g, '/')]) {
      const loc = await engine.discover(p);
      expect(loc && nodePath.resolve(loc.root).toLowerCase()).toBe(nodePath.resolve(dir).toLowerCase());
    }
    const { repo } = await open(lowerDrive);
    const changes: unknown[] = [];
    repo.onDidChange((e) => changes.push(e));
    await repo.refresh!();
    writeFiles(dir, { 'a.md': 'b\n' });
    git(dir, ['commit', '-qam', 'external']);
    const upper = nodePath.join(dir, '.git', 'refs', 'heads', 'main');
    repo.ingestGitDirEvents!([{ type: 'update', path: upper[0]!.toUpperCase() + upper.slice(1) }]);
    await waitFor(() => changes.length === 1);
  });
});

describe('many paths at once (Windows command lines are limited to 32,767 characters)', () => {
  it('discards, records moves and filters status and diffs for 1,500 new pages', async () => {
    const dir = initRepo({ 'README.md': 'r\n' });
    const names = Array.from({ length: 1500 }, (_, i) => `docs/a-rather-long-folder-name/new-page-number-${String(i).padStart(4, '0')}.md`);
    writeFiles(dir, Object.fromEntries(names.map((n) => [n, `${n}\n`])));
    const { repo } = await open(dir);
    expect((await repo.status({ pathspec: names })).length).toBe(1500);
    expect((await repo.diffTrees('HEAD', WORKTREE_REV, { pathspec: names })).length).toBe(1500);
    await repo.discard(names);
    expect(await repo.status()).toEqual([]);
    writeFiles(dir, Object.fromEntries(names.map((n) => [n, `${n}\n`])));
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'pages']);
    const moves = names.map((from) => ({ from, to: from.replace('a-rather-long-folder-name', 'renamed-folder') }));
    mkdirSync(nodePath.join(dir, 'docs', 'renamed-folder'));
    for (const m of moves) writeFileSync(nodePath.join(dir, ...m.to.split('/')), readFileSync(nodePath.join(dir, ...m.from.split('/'))));
    rmSync(nodePath.join(dir, 'docs', 'a-rather-long-folder-name'), { recursive: true });
    await repo.recordMoves(moves);
    const st = await repo.status();
    expect(st.length).toBe(1500);
    expect(st.every((e) => e.index === 'renamed' && e.worktree === 'unmodified')).toBe(true);
    await repo.commit({ message: 'move', only: moves.flatMap((m) => [m.from, m.to]) });
    expect(await repo.status()).toEqual([]);
  });
});

describe('the long-lived cat-file child', () => {
  it('recovers when the child dies and keeps answers in order under concurrent reads', async () => {
    const dir = initRepo(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}.md`, `page ${i}\n`.repeat(i + 1)])));
    const handles: { kill(): void; exited: Promise<unknown>; args: readonly string[] }[] = [];
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: (c, a, o) => inner.run(c, a, o),
      spawn: (c, a, o) => {
        const h = inner.spawn(c, a, o);
        handles.push({ kill: () => h.kill(), exited: h.exited, args: a });
        return h;
      },
    };
    const { repo } = await open(dir, { runner });
    const expected = (i: number) => `page ${i}\n`.repeat(i + 1);
    const all = await Promise.all(Array.from({ length: 30 }, (_, i) => repo.readBlob('HEAD', `p${i}.md`)));
    expect(all.map((b) => dec(b.bytes))).toEqual(Array.from({ length: 30 }, (_, i) => expected(i)));
    const cat = handles.filter((h) => h.args.includes('cat-file'));
    expect(cat).toHaveLength(1);
    cat[0]!.kill();
    // The child is gone (#188: waits for its exit, not for a fixed 500 ms), and its pipes' close events have run.
    await cat[0]!.exited;
    await new Promise((r) => setTimeout(r, 0));
    expect(dec((await repo.readBlob('HEAD', 'p7.md')).bytes)).toBe(expected(7));
    const oids = all.map((b) => b.oid);
    const [batch, single] = await Promise.all([collect(repo.readBlobs(oids)), repo.readBlob('HEAD', 'p3.md')]);
    expect(batch.map(([o]) => o)).toEqual(oids);
    expect(dec(single.bytes)).toBe(expected(3));
  });
});
