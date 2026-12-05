import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { INDEX_REV, WORKTREE_REV, type CommitInfo, type RepoChange } from '../src/index';
import { cleanupTempDirs, git, gitTry, initRepo, isWindows, openRepo, tempDir, writeFiles } from './helpers/node';

const repos: { dispose(): void }[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});

async function open(dir: string, o: Parameters<typeof openRepo>[1] = {}) {
  const r = await openRepo(dir, o);
  repos.push(r.repo);
  return r;
}

const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe('working tree and index (FR-GIT-01)', () => {
  it('reports status with renames, untracked files, spaces and non-ASCII names; ignored files excluded', async () => {
    const dir = initRepo({ 'docs/a b.md': 'one\ntwo\nthree\nfour\nfive\n', 'docs/café.md': 'x\n', '.gitignore': '*.local.md\n' });
    const { repo } = await open(dir);
    git(dir, ['mv', 'docs/a b.md', 'docs/moved file.md']);
    writeFiles(dir, { 'docs/new page.md': 'new\n', 'docs/notes.local.md': 'ignored\n', 'docs/café.md': 'y\n' });
    const st = await repo.status();
    const byPath = Object.fromEntries(st.map((e) => [e.path, e]));
    expect(byPath['docs/moved file.md']).toMatchObject({ kind: 'tracked', index: 'renamed', origPath: 'docs/a b.md', score: 100 });
    expect(byPath['docs/new page.md']).toMatchObject({ kind: 'untracked' });
    expect(byPath['docs/café.md']).toMatchObject({ kind: 'tracked', index: 'unmodified', worktree: 'modified' });
    expect(byPath['docs/notes.local.md']).toBeUndefined();
    // limited to a pathspec (literal: brackets and stars are not globs)
    const one = await repo.status({ pathspec: ['docs/café.md'] });
    expect(one.map((e) => e.path)).toEqual(['docs/café.md']);
  });

  it('does not rewrite .git/index on status (no optional locks)', async () => {
    const dir = initRepo();
    const { repo } = await open(dir);
    writeFileSync(nodePath.join(dir, 'README.md'), '# Hello\n'); // same content, new mtime
    const before = readFileSync(nodePath.join(dir, '.git', 'index'));
    await repo.status();
    expect(readFileSync(nodePath.join(dir, '.git', 'index')).equals(before)).toBe(true);
  });

  it('stages, unstages and discards (tracked and untracked)', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a2\n', 'c [x].md': 'c\n' });
    rmSync(nodePath.join(dir, 'b.md'));
    await repo.stage(['a.md', 'b.md', 'c [x].md']);
    let st = await repo.status();
    expect(st.map((e) => [e.path, e.index, e.worktree])).toEqual([
      ['a.md', 'modified', 'unmodified'],
      ['b.md', 'deleted', 'unmodified'],
      ['c [x].md', 'added', 'unmodified'],
    ]);
    await repo.unstage(['a.md', 'b.md', 'c [x].md']);
    st = await repo.status();
    expect(st.find((e) => e.path === 'a.md')).toMatchObject({ index: 'unmodified', worktree: 'modified' });
    expect(st.find((e) => e.path === 'c [x].md')).toMatchObject({ kind: 'untracked' });
    await repo.discard(['a.md', 'b.md', 'c [x].md']);
    expect(await repo.status()).toEqual([]);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('a\n');
    expect(existsSync(nodePath.join(dir, 'c [x].md'))).toBe(false);
  });

  it('unstages on an unborn branch', async () => {
    const fresh = tempDir();
    git(fresh, ['init', '-q', '-b', 'main']);
    const { repo: r2 } = await open(fresh);
    writeFiles(fresh, { 'x.md': 'x\n' });
    await r2.stage(['x.md']);
    expect((await r2.status())[0]).toMatchObject({ index: 'added' });
    await r2.unstage(['x.md']);
    expect((await r2.status())[0]).toMatchObject({ kind: 'untracked' });
    expect((await r2.snapshot()).head).toEqual({ oid: null, branch: 'main', detached: false });
    const log: CommitInfo[] = [];
    for await (const c of r2.log({})) log.push(c);
    expect(log).toEqual([]);
  });

  it('moves with git mv, including case-only renames and untracked files', async () => {
    const dir = initRepo({ 'docs/guide.md': 'g\n', 'docs/Readme.md': 'r\n' });
    const { repo } = await open(dir);
    await repo.move('docs/guide.md', 'docs/new folder/guide.md');
    await repo.move('docs/Readme.md', 'docs/README.md');
    writeFiles(dir, { 'scratch.md': 's\n' });
    await repo.move('scratch.md', 'notes/scratch.md');
    const st = await repo.status();
    expect(st.find((e) => e.path === 'docs/new folder/guide.md')).toMatchObject({ index: 'renamed', origPath: 'docs/guide.md' });
    expect(st.find((e) => e.path === 'docs/README.md')).toMatchObject({ index: 'renamed', origPath: 'docs/Readme.md' });
    expect(st.find((e) => e.path === 'notes/scratch.md')).toMatchObject({ kind: 'untracked' });
    expect(git(dir, ['ls-files'])).toContain('docs/README.md');
  });

  it('records moves done on disk so status shows a 100% rename', async () => {
    const dir = initRepo({ 'docs/a.md': 'alpha\nbeta\n', 'docs/dir/x.md': 'x\n' });
    const { repo } = await open(dir);
    rmSync(nodePath.join(dir, 'docs/a.md'));
    writeFiles(dir, { 'docs/b.md': 'alpha\nbeta\n' });
    const fs = await import('node:fs');
    fs.renameSync(nodePath.join(dir, 'docs/dir'), nodePath.join(dir, 'docs/moved'));
    await repo.recordMoves([
      { from: 'docs/a.md', to: 'docs/b.md' },
      { from: 'docs/dir', to: 'docs/moved' },
    ]);
    const st = await repo.status();
    expect(st.find((e) => e.path === 'docs/b.md')).toMatchObject({ index: 'renamed', worktree: 'unmodified', origPath: 'docs/a.md', score: 100 });
    expect(st.find((e) => e.path === 'docs/moved/x.md')).toMatchObject({ index: 'renamed', origPath: 'docs/dir/x.md' });
  });

  it('lists index entries below a prefix', async () => {
    const dir = initRepo({ 'docs/a.md': 'a\n', 'docs/sub/é b.md': 'b\n', 'src/x.ts': 'x\n' });
    const { repo } = await open(dir);
    const entries = [];
    for await (const e of repo.indexEntries('docs')) entries.push(e);
    expect(entries.map((e) => [e.path, e.stage, e.mode])).toEqual([
      ['docs/a.md', 0, '100644'],
      ['docs/sub/é b.md', 0, '100644'],
    ]);
    expect(entries[0]!.oid).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('objects (FR-GIT-09)', () => {
  it('reads blobs at revisions and the index, and batches by oid through one long-lived cat-file', async () => {
    const dir = initRepo({ 'docs/page one.md': 'v1\n' });
    git(dir, ['tag', 'v1']);
    writeFiles(dir, { 'docs/page one.md': 'v2\n', 'bin.png': new Uint8Array([0, 1, 2, 255, 10, 0]) });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'second']);
    writeFiles(dir, { 'docs/page one.md': 'v3\n' });
    git(dir, ['add', '-A']);
    // Idle long enough that slow spawns between the reads (rev-parse for "nope", a loaded machine) do not close it.
    const { repo } = await open(dir, { catFileIdleMs: 1500 });
    expect(dec((await repo.readBlob('v1', 'docs/page one.md')).bytes)).toBe('v1\n');
    expect(dec((await repo.readBlob('HEAD', 'docs/page one.md')).bytes)).toBe('v2\n');
    expect(dec((await repo.readBlob(INDEX_REV, 'docs/page one.md')).bytes)).toBe('v3\n');
    const bin = await repo.readBlob('HEAD', 'bin.png');
    expect([...bin.bytes]).toEqual([0, 1, 2, 255, 10, 0]);
    await expect(repo.readBlob('HEAD', 'missing.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(repo.readBlob('nope', 'docs/page one.md')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.readBlob('--output=x', 'docs/page one.md')).rejects.toMatchObject({ code: 'INVALID_REF' });

    const oids = git(dir, ['rev-parse', 'v1:docs/page one.md', 'HEAD:docs/page one.md', 'HEAD:bin.png']).split('\n');
    const got: [string, string][] = [];
    for await (const [oid, bytes] of repo.readBlobs([oids[0]!, 'f'.repeat(40), oids[1]!, oids[2]!])) got.push([oid, dec(bytes).slice(0, 3)]);
    expect(got.map((g) => g[0])).toEqual([oids[0], oids[1], oids[2]]);
    const cli = repo as unknown as { catFileState: { running: boolean; spawned: number } };
    expect(cli.catFileState).toEqual({ running: true, spawned: 1 });
    await new Promise((r) => setTimeout(r, 2200));
    expect(cli.catFileState.running).toBe(false);
    expect(dec((await repo.readBlob('v1', 'docs/page one.md')).bytes)).toBe('v1\n');
    expect(cli.catFileState.spawned).toBe(2);
  });

  it('reads the index as it is now, also after the long-lived cat-file read it once', async () => {
    // Regression: cat-file loads the index once per process, so after staging, the staged diff showed the old text.
    const dir = initRepo({ 'docs/a.md': 'v1\n' });
    const { repo } = await open(dir, { catFileIdleMs: 60_000 });
    writeFiles(dir, { 'docs/a.md': 'v2\n' });
    git(dir, ['add', '-A']);
    expect(dec((await repo.readBlob(INDEX_REV, 'docs/a.md')).bytes)).toBe('v2\n');
    writeFiles(dir, { 'docs/a.md': 'v3\n' });
    git(dir, ['add', '-A']);
    expect(dec((await repo.readBlob(INDEX_REV, 'docs/a.md')).bytes)).toBe('v3\n');
    git(dir, ['rm', '-q', '--cached', 'docs/a.md']);
    await expect(repo.readBlob(INDEX_REV, 'docs/a.md')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('resolves revisions and lists trees', async () => {
    const dir = initRepo({ 'docs/a.md': 'a\n', 'docs/b/c.md': 'c\n', 'x.md': 'x\n' });
    const { repo } = await open(dir);
    const head = git(dir, ['rev-parse', 'HEAD']);
    expect(await repo.resolve('HEAD')).toBe(head);
    expect(await repo.resolve('main')).toBe(head);
    await expect(repo.resolve('does-not-exist')).rejects.toMatchObject({ code: 'INVALID_REF' });
    const tree = [];
    for await (const e of repo.listTree('HEAD', 'docs')) tree.push(e.path);
    expect(tree).toEqual(['docs/a.md', 'docs/b/c.md']);
  });

  it('reads with filters and restores from a revision (autocrlf=true)', async () => {
    const dir = initRepo({ 'a.md': 'one\ntwo\n' });
    git(dir, ['config', 'core.autocrlf', 'true']);
    rmSync(nodePath.join(dir, 'a.md'));
    git(dir, ['checkout', '--', 'a.md']);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('one\r\ntwo\r\n');
    const { repo } = await open(dir);
    expect(await repo.status()).toEqual([]);
    expect(dec((await repo.readBlob('HEAD', 'a.md')).bytes)).toBe('one\ntwo\n');
    const cli = repo as unknown as { readBlob(rev: string, p: string, o: { filters: boolean }): Promise<{ bytes: Uint8Array }> };
    expect(dec((await cli.readBlob('HEAD', 'a.md', { filters: true })).bytes)).toBe('one\r\ntwo\r\n');
    writeFiles(dir, { 'a.md': 'changed\r\n' });
    await repo.restore!(['a.md'], { source: 'HEAD' });
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('one\r\ntwo\r\n');
    writeFiles(dir, { 'a.md': 'changed\r\n' });
    await repo.discard(['a.md']);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('one\r\ntwo\r\n');
    expect(await repo.status()).toEqual([]);
  });
});

describe('history and diff (FR-GIT-08, FR-DIFF-01/03/12)', () => {
  const setup = () => {
    const dir = initRepo({ 'docs/deploy.md': 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n', 'docs/other.md': 'o\n' });
    mkdirSync(nodePath.join(dir, 'docs/guides'));
    git(dir, ['mv', 'docs/deploy.md', 'docs/guides/déploy guide.md']);
    git(dir, ['commit', '-q', '-m', 'docs: move deploy guide\n\nwith a body\nof two lines']);
    writeFiles(dir, { 'docs/guides/déploy guide.md': 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\n' });
    git(dir, ['commit', '-q', '-am', 'docs: add line 7']);
    return dir;
  };

  it('follows renames in log and fills pathAtCommit and changes', async () => {
    const dir = setup();
    const { repo } = await open(dir);
    const commits: CommitInfo[] = [];
    for await (const c of repo.log({ paths: ['docs/guides/déploy guide.md'], follow: true })) commits.push(c);
    expect(commits.map((c) => [c.subject, c.pathAtCommit])).toEqual([
      ['docs: add line 7', 'docs/guides/déploy guide.md'],
      ['docs: move deploy guide', 'docs/guides/déploy guide.md'],
      ['initial', 'docs/deploy.md'],
    ]);
    expect(commits[1]!.body).toBe('with a body\nof two lines');
    expect(commits[0]!.author).toMatchObject({ name: 'Test User', email: 'test@example.com' });
    expect(commits[0]!.author.date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(commits[0]!.parents).toEqual([commits[1]!.oid]);
    expect(commits[0]!.changes).toBeUndefined();

    const withChanges: CommitInfo[] = [];
    for await (const c of repo.log({ nameStatus: true })) withChanges.push(c);
    expect(withChanges[1]!.changes).toEqual([{ status: 'R', path: 'docs/guides/déploy guide.md', oldPath: 'docs/deploy.md', similarity: 100 }]);
  });

  it('follows a rename staged in the index but not committed yet from its name at HEAD', async () => {
    // Regression: right after a page was moved (GitEdit stages the move), its history was empty until the commit.
    const dir = setup();
    const { repo } = await open(dir);
    rmSync(nodePath.join(dir, 'docs/guides/déploy guide.md'));
    writeFiles(dir, { 'docs/rollout/déploy.md': 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nedited after the move\n' });
    await repo.recordMoves([{ from: 'docs/guides/déploy guide.md', to: 'docs/rollout/déploy.md' }]);
    const follow = async (path: string) => {
      const out: [string, string | undefined][] = [];
      for await (const c of repo.log({ paths: [path], follow: true })) out.push([c.subject, c.pathAtCommit]);
      return out;
    };
    expect(await follow('docs/rollout/déploy.md')).toEqual([
      ['docs: add line 7', 'docs/guides/déploy guide.md'],
      ['docs: move deploy guide', 'docs/guides/déploy guide.md'],
      ['initial', 'docs/deploy.md'],
    ]);
    const limited: string[] = [];
    for await (const c of repo.log({ paths: ['docs/rollout/déploy.md'], follow: true, limit: 1 })) limited.push(c.subject);
    expect(limited).toEqual(['docs: add line 7']);
    // Files that were not moved follow as before.
    expect(await follow('docs/other.md')).toEqual([['initial', 'docs/other.md']]);
  });

  it('pages history and searches messages', async () => {
    const dir = setup();
    const { repo } = await open(dir);
    const p1 = await repo.logPage!({ limit: 2 });
    expect(p1.items.map((c) => c.subject)).toEqual(['docs: add line 7', 'docs: move deploy guide']);
    expect(p1.cursor).toBe('2');
    const p2 = await repo.logPage!({ limit: 2, cursor: p1.cursor! });
    expect(p2.items.map((c) => c.subject)).toEqual(['initial']);
    expect(p2.cursor).toBeNull();
    const found: string[] = [];
    for await (const c of repo.log({ grep: 'MOVE' })) found.push(c.subject);
    expect(found).toEqual(['docs: move deploy guide']);
  });

  it('walks every branch, remote-tracking branch and tag in date order (FR-GIT-16)', async () => {
    const dir = initRepo({ 'docs/a.md': 'a\n' });
    const env = (d: string) => ({ GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d });
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'main 1'], { env: env('2026-01-02T10:00:00Z') });
    git(dir, ['tag', 'v1']);
    git(dir, ['checkout', '-q', '-b', 'docs/x']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'x 1'], { env: env('2026-01-03T10:00:00Z') });
    git(dir, ['checkout', '-q', 'main']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'main 2'], { env: env('2026-01-04T10:00:00Z') });
    // A remote-only branch, and a commit only reachable from it.
    git(dir, ['checkout', '-q', '-b', 'tmp', 'v1']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'remote 1'], { env: env('2026-01-05T10:00:00Z') });
    git(dir, ['update-ref', 'refs/remotes/origin/docs/y', 'HEAD']);
    git(dir, ['checkout', '-q', 'main']);
    git(dir, ['branch', '-q', '-D', 'tmp']);
    const { repo } = await open(dir);
    const all: CommitInfo[] = [];
    for await (const c of repo.log({ allRefs: true, order: 'date' })) all.push(c);
    expect(all.map((c) => c.subject)).toEqual(['remote 1', 'main 2', 'x 1', 'main 1', 'initial']);
    // Children always come before their parents.
    const row = new Map(all.map((c, i) => [c.oid, i]));
    for (const c of all) for (const p of c.parents) expect(row.get(p)!).toBeGreaterThan(row.get(c.oid)!);
    const page = await repo.logPage!({ allRefs: true, order: 'date', limit: 2, cursor: '2' });
    expect(page.items.map((c) => c.subject)).toEqual(['x 1', 'main 1']);
    // `rev` alone still walks one branch.
    const main: string[] = [];
    for await (const c of repo.log({ rev: 'main' })) main.push(c.subject);
    expect(main).toEqual(['main 2', 'main 1', 'initial']);
  });

  it('yields nothing for every ref of a repository without commits', async () => {
    const dir = tempDir();
    git(dir, ['init', '-q', '-b', 'main']);
    const { repo } = await open(dir);
    const all: CommitInfo[] = [];
    for await (const c of repo.log({ allRefs: true, order: 'date' })) all.push(c);
    expect(all).toEqual([]);
  });

  it('stops git when the consumer breaks early', async () => {
    const dir = setup();
    const { repo } = await open(dir);
    for await (const c of repo.log({})) {
      expect(c.subject).toBe('docs: add line 7');
      break;
    }
  });

  it('diffs trees with rename detection, numstat, the index and the working tree', async () => {
    const dir = setup();
    const { repo } = await open(dir);
    const d = await repo.diffTrees('HEAD~2', 'HEAD', { numstat: true });
    expect(d).toEqual([
      expect.objectContaining({ status: 'R', path: 'docs/guides/déploy guide.md', oldPath: 'docs/deploy.md', similarity: 85, additions: 1, deletions: 0 }),
    ]);
    expect((await repo.diffTrees('HEAD~2', 'HEAD', { renames: false })).map((c) => c.status).sort()).toEqual(['A', 'D']);
    writeFiles(dir, { 'docs/other.md': 'o2\n', 'docs/untracked.md': 'u\n' });
    git(dir, ['mv', 'docs/guides/déploy guide.md', 'docs/final.md']);
    const idx = await repo.diffTrees('HEAD', INDEX_REV);
    expect(idx).toEqual([expect.objectContaining({ status: 'R', path: 'docs/final.md', oldPath: 'docs/guides/déploy guide.md' })]);
    const wt = await repo.diffTrees('HEAD', WORKTREE_REV);
    expect(wt.map((c) => [c.status, c.path]).sort()).toEqual([
      ['A', 'docs/untracked.md'],
      ['M', 'docs/other.md'],
      ['R', 'docs/final.md'],
    ]);
    const files = await repo.diffTrees(INDEX_REV, WORKTREE_REV, { pathspec: ['docs'] });
    expect(files.map((c) => [c.status, c.path]).sort()).toEqual([
      ['A', 'docs/untracked.md'],
      ['M', 'docs/other.md'],
    ]);
    await expect(repo.diffTrees(WORKTREE_REV, 'HEAD')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('computes merge bases, commit counts and blame', async () => {
    const dir = setup();
    const { repo } = await open(dir);
    expect(await repo.mergeBase('HEAD', 'HEAD~1')).toBe(git(dir, ['rev-parse', 'HEAD~1']));
    expect(await repo.countCommits('HEAD~2', 'HEAD')).toBe(2);
    const blame = await repo.blame!('HEAD', 'docs/guides/déploy guide.md');
    expect(blame.map((b) => [b.startLine, b.lineCount, b.summary])).toEqual([
      [1, 6, 'initial'],
      [7, 1, 'docs: add line 7'],
    ]);
    expect(blame[0]!.origPath).toBe('docs/deploy.md');
    expect(blame[0]!.author.name).toBe('Test User');
  });
});

describe('commits (FR-GIT-02, FR-GIT-15)', () => {
  it('commits with sign-off, streams hook output and reports a summary', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    writeFileSync(nodePath.join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\necho "checking pages"\nexit 0\n', { mode: 0o755 });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a\nb\n', 'n.md': 'n\n' });
    await repo.stage(['a.md', 'n.md']);
    const lines: string[] = [];
    const r = await repo.commit({ message: '# Heading kept\n\nBody', signoff: true, sign: false, onOutput: (l) => lines.push(l) });
    expect(r.oid).toBe(git(dir, ['rev-parse', 'HEAD']));
    expect(r.branch).toBe('main');
    expect(r.summary).toEqual({ files: 2, additions: 2, deletions: 0 });
    expect(r.hooks).toEqual([{ name: 'pre-commit', output: 'checking pages' }]);
    expect(lines).toContain('checking pages');
    const msg = git(dir, ['log', '-1', '--format=%B']);
    expect(msg).toContain('# Heading kept');
    expect(msg).toContain('Signed-off-by: Test User <test@example.com>');
    await expect(repo.commit({ message: 'nothing' })).rejects.toMatchObject({ code: 'NOTHING_TO_COMMIT' });
  });

  it('fails with HOOK_FAILED and the hook output', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    writeFileSync(nodePath.join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\necho "conflict markers in a.md" >&2\nexit 1\n', { mode: 0o755 });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    await expect(repo.commit({ message: 'x' })).rejects.toMatchObject({
      code: 'HOOK_FAILED',
      details: expect.objectContaining({ hook: 'pre-commit', output: 'conflict markers in a.md' }),
    });
    expect((await repo.identity()).hooks).toEqual(['pre-commit']);
  });

  it('tells hook output that does not end with a line break from the trace2 event after it', async () => {
    // printf, echo -n, process.stderr.write: git's trace2 event lands on the same line as the hook's last words.
    const failing = initRepo({ 'a.md': 'a\n' });
    writeFileSync(nodePath.join(failing, '.git/hooks/pre-commit'), '#!/bin/sh\nprintf "Spelling check failed in a.md" >&2\nexit 1\n', { mode: 0o755 });
    const f = await open(failing);
    writeFiles(failing, { 'a.md': 'b\n' });
    await f.repo.stage(['a.md']);
    const err = await f.repo.commit({ message: 'x' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'HOOK_FAILED', details: expect.objectContaining({ hook: 'pre-commit', output: 'Spelling check failed in a.md' }) });

    const passing = initRepo({ 'a.md': 'a\n' });
    writeFileSync(nodePath.join(passing, '.git/hooks/pre-commit'), '#!/bin/sh\nprintf "checked 3 pages"\nexit 0\n', { mode: 0o755 });
    const p = await open(passing);
    writeFiles(passing, { 'a.md': 'b\n' });
    await p.repo.stage(['a.md']);
    const lines: string[] = [];
    const r = await p.repo.commit({ message: 'x', onOutput: (l) => lines.push(l) });
    expect(r.hooks).toEqual([{ name: 'pre-commit', output: 'checked 3 pages' }]);
    expect(lines.filter((l) => l.includes('"event"'))).toEqual([]);
    expect(lines).toContain('checked 3 pages');
  });

  it('fails with SIGNING_FAILED when signing is requested and the signer fails', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['config', 'gpg.program', nodePath.join(dir, 'no-such-gpg')]);
    git(dir, ['config', 'user.signingkey', 'ABCDEF']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    await repo.stage(['a.md']);
    await expect(repo.commit({ message: 'x', sign: true })).rejects.toMatchObject({ code: 'SIGNING_FAILED' });
    const r = await repo.commit({ message: 'x', sign: false });
    expect(r.summary.files).toBe(1);
  });

  it('reads identity, template, signing and the pull strategy from config (Q-18)', async () => {
    const dir = initRepo();
    writeFileSync(nodePath.join(dir, 'template.txt'), 'docs: \n\nWhy:\n');
    git(dir, ['config', 'commit.template', nodePath.join(dir, 'template.txt')]);
    git(dir, ['config', 'commit.gpgsign', 'true']);
    git(dir, ['config', 'gpg.format', 'ssh']);
    git(dir, ['config', 'pull.rebase', 'true']);
    const { repo } = await open(dir);
    const id = await repo.identity();
    expect(id).toMatchObject({
      name: 'Test User',
      email: 'test@example.com',
      commitTemplate: 'docs: \n\nWhy:\n',
      signing: { enabled: true, format: 'ssh' },
      pullStrategy: 'rebase',
    });
    expect(await repo.config('pull.rebase')).toBe('true');
    expect(await repo.config('no.such')).toBeNull();
    await expect(repo.config('--global')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('branches (FR-GIT-04)', () => {
  it('creates, lists, switches and deletes branches; validates names', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    await repo.createBranch('docs/new-page');
    await expect(repo.createBranch('docs/new-page')).rejects.toMatchObject({ code: 'BRANCH_EXISTS' });
    await expect(repo.createBranch('bad..name')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.createBranch('-f')).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.createBranch('@{-1}')).rejects.toMatchObject({ code: 'INVALID_REF' });
    const bs = await repo.branches();
    expect(bs.map((b) => [b.name, b.isCurrent, b.kind])).toEqual([
      ['docs/new-page', false, 'local'],
      ['main', true, 'local'],
    ]);
    expect(bs[1]!.lastCommit).toMatchObject({ authorName: 'Test User', subject: 'initial' });
    const r = await repo.checkout('docs/new-page', { localChanges: 'fail' });
    expect(r).toMatchObject({ branch: 'docs/new-page' });
    await expect(repo.deleteBranch('docs/new-page')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await repo.checkout('main', { localChanges: 'carry' });
    writeFiles(dir, { 'b.md': 'b\n' });
    git(dir, ['checkout', '-q', '-b', 'unmerged']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'b']);
    git(dir, ['checkout', '-q', 'main']);
    await expect(repo.deleteBranch('unmerged')).rejects.toMatchObject({ code: 'CONFLICT', details: expect.objectContaining({ reason: 'unmerged' }) });
    await repo.deleteBranch('unmerged', { force: true });
    await repo.deleteBranch('docs/new-page');
    expect((await repo.branches()).map((b) => b.name)).toEqual(['main']);
  });

  it('reports branches checked out in other worktrees, refuses them typed, and prunes deleted worktrees', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const parent = tempDir();
    const notes = nodePath.join(parent, 'wt-notes');
    const gone = nodePath.join(parent, 'wt-gone');
    git(dir, ['worktree', 'add', '-q', '-b', 'docs/notes', notes]);
    git(dir, ['worktree', 'add', '-q', '-b', 'docs/gone', gone]);
    rmSync(gone, { recursive: true, force: true });
    const { repo } = await open(dir);
    const bs = await repo.branches();
    expect(bs.find((b) => b.name === 'main')?.worktreePath).toBeUndefined();
    expect(bs.find((b) => b.name === 'docs/notes')?.worktreePath).toMatch(/[\\/]wt-notes$/);
    expect(bs.find((b) => b.name === 'docs/gone')?.worktreePath).toMatch(/[\\/]wt-gone$/);

    // Local changes set aside for the switch come back when git refuses it.
    writeFiles(dir, { 'a.md': 'changed\n' });
    const err = await repo.checkout('docs/notes', { localChanges: 'stash' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BRANCH_IN_WORKTREE', details: expect.objectContaining({ branch: 'docs/notes' }) });
    expect((err as { details: { worktreePath: string } }).details.worktreePath).toMatch(/[\\/]wt-notes$/);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('changed\n');
    expect((await repo.snapshot()).head.branch).toBe('main');
    await expect(repo.deleteBranch('docs/notes', { force: true })).rejects.toMatchObject({ code: 'BRANCH_IN_WORKTREE' });

    // prune forgets only the deleted folder; its branch opens here afterwards.
    await repo.pruneWorktrees();
    const after = await repo.branches();
    expect(after.find((b) => b.name === 'docs/gone')?.worktreePath).toBeUndefined();
    expect(after.find((b) => b.name === 'docs/notes')?.worktreePath).toMatch(/[\\/]wt-notes$/);
    await repo.checkout('docs/gone', { localChanges: 'carry' });
    expect((await repo.snapshot()).head.branch).toBe('docs/gone');

    // Another worktree switching branches changes no ref here, but its branch is free now: a `worktree` change.
    await repo.refresh();
    git(notes, ['switch', '-q', '-c', 'docs/elsewhere']);
    expect((await repo.refresh())?.kinds).toContain('worktree');
    expect((await repo.branches()).find((b) => b.name === 'docs/notes')?.worktreePath).toBeUndefined();
  });

  it('deletes branches open in other worktrees with their folder, checking everything first (FR-GIT-04)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const parent = tempDir();
    const folder = (name: string) => nodePath.join(parent, name);
    for (const b of ['keep', 'dirty', 'gone', 'gone-too', 'locked', 'unmerged']) git(dir, ['worktree', 'add', '-q', '-b', `docs/${b}`, folder(`wt-${b}`)]);
    git(dir, ['worktree', 'lock', folder('wt-locked')]);
    rmSync(folder('wt-gone'), { recursive: true, force: true });
    rmSync(folder('wt-gone-too'), { recursive: true, force: true });
    writeFiles(folder('wt-dirty'), { 'new.md': 'not committed\n' });
    writeFiles(folder('wt-unmerged'), { 'u.md': 'u\n' });
    git(folder('wt-unmerged'), ['add', '-A']);
    git(folder('wt-unmerged'), ['commit', '-q', '-m', 'only here']);
    writeFiles(folder('wt-unmerged'), { 'draft.md': 'not committed\n' });
    const { repo } = await open(dir);
    const ws = await repo.worktrees();
    expect(ws.map((w) => [nodePath.basename(w.path), w.branch, w.isMain, w.locked, w.missing])).toEqual([
      [nodePath.basename(dir), 'main', true, false, false],
      ['wt-dirty', 'docs/dirty', false, false, false],
      ['wt-gone', 'docs/gone', false, false, true],
      ['wt-gone-too', 'docs/gone-too', false, false, true],
      ['wt-keep', 'docs/keep', false, false, false],
      ['wt-locked', 'docs/locked', false, true, false],
      ['wt-unmerged', 'docs/unmerged', false, false, false],
    ]);
    const branches = await repo.branches();
    expect(branches.find((b) => b.name === 'docs/gone')).toMatchObject({ worktreeMissing: true });
    expect(branches.find((b) => b.name === 'docs/keep')?.worktreeMissing).toBeUndefined();

    // A gone folder no longer blocks deleting its branch, and only that folder is forgotten.
    await repo.deleteBranch('docs/gone');
    expect((await repo.worktrees()).map((w) => nodePath.basename(w.path))).toContain('wt-gone-too');
    // An existing folder goes only when asked.
    await expect(repo.deleteBranch('docs/keep')).rejects.toMatchObject({ code: 'BRANCH_IN_WORKTREE' });
    expect(existsSync(folder('wt-keep'))).toBe(true);
    await repo.deleteBranch('docs/keep', { removeWorktree: true });
    expect(existsSync(folder('wt-keep'))).toBe(false);
    await expect(repo.deleteBranch('docs/dirty', { removeWorktree: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'dirty' }),
    });
    expect(existsSync(nodePath.join(folder('wt-dirty'), 'new.md'))).toBe(true);
    await repo.deleteBranch('docs/dirty', { removeWorktree: true, forceWorktree: true });
    expect(existsSync(folder('wt-dirty'))).toBe(false);
    await expect(repo.deleteBranch('docs/locked', { removeWorktree: true, forceWorktree: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'locked' }),
    });
    expect(existsSync(folder('wt-locked'))).toBe(true);
    // Unmerged commits are found before the folder (and its uncommitted file) is touched.
    await expect(repo.deleteBranch('docs/unmerged', { removeWorktree: true, forceWorktree: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'unmerged' }),
    });
    expect(existsSync(nodePath.join(folder('wt-unmerged'), 'draft.md'))).toBe(true);
    await repo.deleteBranch('docs/unmerged', { force: true, removeWorktree: true, forceWorktree: true });
    expect(existsSync(folder('wt-unmerged'))).toBe(false);

    // From a linked worktree, the main folder's branch is marked and never removed.
    git(dir, ['worktree', 'unlock', folder('wt-locked')]);
    const { repo: linked } = await open(folder('wt-locked'));
    expect((await linked.branches()).find((b) => b.name === 'main')).toMatchObject({ worktreeMain: true });
    await expect(linked.deleteBranch('main', { removeWorktree: true, forceWorktree: true })).rejects.toMatchObject({
      code: 'BRANCH_IN_WORKTREE',
      details: expect.objectContaining({ main: true }),
    });
    expect(existsSync(nodePath.join(dir, 'a.md'))).toBe(true);
    expect((await repo.branches()).map((b) => b.name)).toEqual(['docs/gone-too', 'docs/locked', 'main']);
  });

  it('with its upstream deleted too, only another branch counts as a merge (FR-GIT-04)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const bare = nodePath.join(tempDir(), 'origin.git');
    git(dir, ['init', '-q', '--bare', bare]);
    git(dir, ['remote', 'add', 'origin', bare]);
    git(dir, ['push', '-q', 'origin', 'main']);
    git(dir, ['checkout', '-q', '-b', 'docs/x']);
    writeFiles(dir, { 'x.md': 'x\n' });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'x']);
    git(dir, ['push', '-q', '-u', 'origin', 'docs/x']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);
    // Merged into its upstream, but the upstream goes too: its commits must be on another branch.
    await expect(repo.deleteBranch('docs/x', { withUpstream: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'unmerged' }),
    });
    git(dir, ['branch', 'docs/copy', 'docs/x']);
    await repo.deleteBranch('docs/x', { withUpstream: true });
    expect(git(dir, ['branch', '--list', 'docs/x']).trim()).toBe('');
  });

  it('carries, stashes or refuses local changes on checkout', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    git(dir, ['branch', 'other']);
    git(dir, ['checkout', '-q', 'other']);
    writeFiles(dir, { 'b.md': 'b on other\n' });
    git(dir, ['commit', '-q', '-am', 'b on other']);
    git(dir, ['checkout', '-q', 'main']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a edited\n' });
    await expect(repo.checkout('other', { localChanges: 'fail' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    const carried = await repo.checkout('other', { localChanges: 'carry' });
    expect(carried.stash).toBeUndefined();
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('a edited\n');
    await repo.checkout('main', { localChanges: 'carry' });
    // carry fails when the change would be overwritten
    writeFiles(dir, { 'b.md': 'b edited on main\n' });
    await expect(repo.checkout('other', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    // stash: changes set aside by sha with a tagged message
    writeFiles(dir, { 'new.md': 'new\n' });
    const stashed = await repo.checkout('other', { localChanges: 'stash' });
    expect(stashed.stash?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(stashed.stash?.message).toMatch(/^GitEdit: Changes set aside on main before switching to other \[[0-9a-f]{8}\]$/);
    expect(await repo.status()).toEqual([]);
    expect(git(dir, ['rev-parse', 'refs/stash'])).toBe(stashed.stash!.oid);
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(stashed.stash!.oid);
    expect(readFileSync(nodePath.join(dir, 'b.md'), 'utf8')).toBe('b edited on main\n');
    expect(readFileSync(nodePath.join(dir, 'new.md'), 'utf8')).toBe('new\n');
    expect(await repo.stashes()).toEqual([]);
  });

  it('checkout with stash sets aside a working tree whose only change is a new file', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'new.md': 'only new\n' });
    const stashed = await repo.checkout('other', { localChanges: 'stash' });
    expect(stashed.stash?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(await repo.status()).toEqual([]);
    await repo.checkout('main', { localChanges: 'fail' });
    await repo.stashPop(stashed.stash!.oid);
    expect(readFileSync(nodePath.join(dir, 'new.md'), 'utf8')).toBe('only new\n');
    // carry and fail leave new files alone (git carries them).
    writeFiles(dir, { 'other-new.md': 'x\n' });
    expect((await repo.checkout('other', { localChanges: 'fail' })).stash).toBeUndefined();
  });

  it('applies and drops stashes by sha even when other stashes are pushed on top', async () => {
    const dir = initRepo({ 'a.md': 'a\n', 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'mine\n' });
    const mine = await repo.stashPush('my work');
    expect(mine).toMatchObject({ branch: 'main', gitEdit: true });
    writeFiles(dir, { 'b.md': 'other tool\n' });
    git(dir, ['stash', 'push', '-q', '-m', 'someone else']);
    expect(git(dir, ['stash', 'list']).split('\n')).toHaveLength(2);
    await repo.stashApply!(mine!.oid);
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('mine\n');
    await repo.stashDrop!(mine!.oid);
    const left = await repo.stashes();
    expect(left.map((s) => s.message)).toEqual(['someone else']);
    expect(await repo.stashPush('nothing to stash here', { includeUntracked: true }).then(() => 'x')).toBe('x');
  });

  it('tags', async () => {
    const dir = initRepo();
    git(dir, ['tag', 'v1']);
    git(dir, ['tag', '-a', 'v2', '-m', 'release 2']);
    const { repo } = await open(dir);
    const tags = await repo.tags();
    const head = git(dir, ['rev-parse', 'HEAD']);
    expect(tags.map((t) => [t.name, t.annotated, t.target === head])).toEqual([
      ['v1', false, true],
      ['v2', true, true],
    ]);
    expect(tags[1]!.oid).not.toBe(head);
  });
});

describe('change detection (FR-GIT-13)', () => {
  it('detects external commits, checkouts and stashes from git-dir events and buffers own operations', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    const changes: RepoChange[] = [];
    const sub = repo.onDidChange((e) => changes.push(e));
    await repo.refresh!();
    expect(changes).toEqual([]);
    // an external commit
    writeFiles(dir, { 'a.md': 'b\n' });
    git(dir, ['commit', '-q', '-am', 'external']);
    repo.ingestGitDirEvents!([
      { type: 'update', path: '.git/refs/heads/main' },
      { type: 'update', path: nodePath.join(dir, '.git', 'index') },
      { type: 'create', path: '.git/objects/ab/cdef' },
    ]);
    await waitFor(() => changes.length === 1);
    expect(changes[0]!.kinds).toEqual(expect.arrayContaining(['head', 'index', 'refs']));
    expect(changes[0]!.ownOperation).toBe(false);
    expect(changes[0]!.snapshot.head.oid).toBe(git(dir, ['rev-parse', 'HEAD']));
    // only a new lock file: ignored
    repo.ingestGitDirEvents!([{ type: 'create', path: 'index.lock' }]);
    await new Promise((r) => setTimeout(r, 300));
    expect(changes).toHaveLength(1);
    // own operation: one change flagged ownOperation
    git(dir, ['branch', 'x']);
    await repo.checkout('x', { localChanges: 'fail' });
    await waitFor(() => changes.length === 2);
    expect(changes[1]!.ownOperation).toBe(true);
    expect(changes[1]!.snapshot.head.branch).toBe('x');
    // external stash, detected by polling (no events)
    writeFiles(dir, { 'a.md': 'c\n' });
    git(dir, ['stash', '-q']);
    const c = await repo.refresh!();
    expect(c?.kinds).toEqual(expect.arrayContaining(['refs', 'index']));
    sub.dispose();
  });

  it('a CliRepo that replaces another reports what changed since the other one last reported (continueChangesFrom)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo: first } = await open(dir);
    first.onDidChange(() => {});
    expect(await first.refresh()).toBeNull(); // baseline
    // Another tool switches the branch; the first CliRepo has not reported it (its debounce would run later).
    git(dir, ['checkout', '-q', '-b', 'topic']);

    const { repo: replacement } = await open(dir);
    replacement.continueChangesFrom(first);
    const changes: RepoChange[] = [];
    replacement.onDidChange((e) => changes.push(e));
    const change = await replacement.refresh();
    expect(change?.kinds).toEqual(expect.arrayContaining(['head']));
    expect(change?.snapshot.head.branch).toBe('topic');
    expect(changes).toHaveLength(1);

    // Without it, a new CliRepo starts from the current state: the switch would go unreported.
    git(dir, ['checkout', '-q', 'main']);
    const { repo: fresh } = await open(dir);
    fresh.onDidChange(() => {});
    expect(await fresh.refresh()).toBeNull();
    // A CliRepo that never checked passes nothing on.
    const { repo: unchecked } = await open(dir);
    const { repo: next } = await open(dir);
    next.continueChangesFrom(unchecked);
    next.onDidChange(() => {});
    expect(await next.refresh()).toBeNull();
  });
});

describe('locks (FR-GIT-12)', () => {
  it('retries a held index.lock with backoff, then fails LOCKED (retryable)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir, { lockRetryDelaysMs: [20, 40] });
    writeFiles(dir, { 'a.md': 'b\n' });
    writeFileSync(nodePath.join(dir, '.git', 'index.lock'), '');
    expect((await repo.snapshot()).locks).toEqual(['index']);
    const started = Date.now();
    const err = await repo.stage(['a.md']).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCKED', retryable: true, details: expect.objectContaining({ attempts: 3 }) });
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    // never deletes another tool's lock
    expect(existsSync(nodePath.join(dir, '.git', 'index.lock'))).toBe(true);
    rmSync(nodePath.join(dir, '.git', 'index.lock'));
  });

  it('succeeds when the other process releases the lock during the backoff (default delays)', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n' });
    const lock = nodePath.join(dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    setTimeout(() => rmSync(lock), 300);
    await repo.stage(['a.md']);
    expect((await repo.status())[0]).toMatchObject({ index: 'modified' });
  });

  it('retries immediately when the watcher reports the lock was released', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    const { repo } = await open(dir, { lockRetryDelaysMs: [5000, 5000] });
    writeFiles(dir, { 'a.md': 'b\n' });
    const lock = nodePath.join(dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    setTimeout(() => {
      rmSync(lock);
      repo.ingestGitDirEvents!([{ type: 'delete', path: lock }]);
    }, 200);
    const started = Date.now();
    await repo.stage(['a.md']);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('safety', () => {
  it('never passes user strings as options', async () => {
    const dir = initRepo({ '-rf.md': 'x\n' });
    const { repo, runner } = await open(dir);
    writeFiles(dir, { '-rf.md': 'y\n', '--force': 'z\n' });
    await repo.stage(['-rf.md', '--force']);
    expect((await repo.status()).map((e) => [e.path, e.index])).toEqual([
      ['--force', 'added'],
      ['-rf.md', 'modified'],
    ]);
    await expect(repo.checkout('--orphan', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'INVALID_REF' });
    await expect(repo.log({ rev: '--all' })[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'INVALID_REF' });
    // every call carries the stable flags
    const gitCalls = runner.calls.filter((c) => !c.args.includes('--version') && c.command !== 'xcode-select');
    expect(gitCalls.length).toBeGreaterThan(2);
    expect(
      gitCalls.every(
        (c) =>
          c.args.slice(0, 14).join(' ') ===
          '-c color.ui=never -c core.quotePath=false -c log.showSignature=false -c core.fsmonitor=false -c protocol.ext.allow=never -c protocol.fd.allow=never -c core.longpaths=true',
      ),
    ).toBe(true);
  });

  it('never runs a core.fsmonitor program from the repository config', async () => {
    // A folder someone else prepared can name any command here; plain `git status` would run it.
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['config', 'core.fsmonitor', 'touch fsmonitor-ran']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'changed\n' });
    expect((await repo.status()).map((e) => e.path)).toEqual(['a.md']);
    expect(existsSync(nodePath.join(dir, 'fsmonitor-ran'))).toBe(false);
  });

  it('works on Windows-style CRLF repos and paths with spaces in the repo root', async () => {
    const dir = initRepo({ 'a.md': 'a\r\nb\r\n' });
    const { repo } = await open(dir);
    expect(await repo.status()).toEqual([]);
    expect(gitTry(dir, ['status', '--porcelain']).stdout).toBe('');
    expect(!isWindows || /^[A-Za-z]:\//.test(repo.location.root)).toBe(true);
  });
});

async function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('other operations in progress (FR-GIT-14)', () => {
  it('detects a cherry-pick started elsewhere, resolves and continues it', async () => {
    const dir = initRepo({ 'a.md': 'base\n' });
    git(dir, ['checkout', '-q', '-b', 'topic']);
    writeFiles(dir, { 'a.md': 'topic\n' });
    git(dir, ['commit', '-qam', 'topic change']);
    const pick = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main change']);
    expect(gitTry(dir, ['cherry-pick', pick]).status).not.toBe(0);
    const { repo } = await open(dir);
    expect(await repo.operation()).toMatchObject({
      kind: 'cherry-pick',
      incoming: pick,
      oursLabel: 'main',
      theirsLabel: pick.slice(0, 7),
      startedByGitEdit: false,
    });
    await expect(repo.checkout('topic', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await repo.resolve('a.md', { take: 'theirs' });
    const r = await repo.continueOperation();
    expect(r).not.toBeNull();
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('topic change');
  });

  it('detects a revert and aborts it', async () => {
    const dir = initRepo({ 'a.md': 'one\n' });
    writeFiles(dir, { 'a.md': 'two\n' });
    git(dir, ['commit', '-qam', 'two']);
    const two = git(dir, ['rev-parse', 'HEAD']);
    writeFiles(dir, { 'a.md': 'three\n' });
    git(dir, ['commit', '-qam', 'three']);
    expect(gitTry(dir, ['revert', '--no-edit', two]).status).not.toBe(0);
    const { repo } = await open(dir);
    expect(await repo.operation()).toMatchObject({ kind: 'revert', incoming: two });
    await repo.abortOperation();
    expect(await repo.operation()).toBeNull();
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('three\n');
  });

  it('keeps a stash whose apply conflicts and labels the sides', async () => {
    const dir = initRepo({ 'a.md': 'base\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'stashed\n' });
    const s = await repo.stashPush('mine');
    writeFiles(dir, { 'a.md': 'committed\n' });
    git(dir, ['commit', '-qam', 'committed']);
    await expect(repo.stashApply!(s!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
    const c = await repo.conflicts();
    expect(c).toEqual([expect.objectContaining({ path: 'a.md', kind: 'both-modified', oursLabel: 'main', theirsLabel: 'Set-aside changes' })]);
    // The labels git wrote on its marker lines, which tell them from a page's own examples.
    expect(c[0]?.markerLabels).toEqual({ ours: 'Updated upstream', theirs: 'Stashed changes' });
    const lines = readFileSync(nodePath.join(dir, 'a.md'), 'utf8').split('\n');
    expect([lines[0], lines.find((l) => l.startsWith('>>>>>>>'))]).toEqual(['<<<<<<< Updated upstream', '>>>>>>> Stashed changes']);
    await repo.resolve('a.md', { take: 'ours' });
    expect(readFileSync(nodePath.join(dir, 'a.md'), 'utf8')).toBe('committed\n');
  });
});

describe('rebase continue and the watcher option', () => {
  it('continues an externally started rebase step by step', async () => {
    const dir = initRepo({ 'a.md': 'base\n', 'b.md': 'b\n' });
    git(dir, ['checkout', '-q', '-b', 'topic']);
    writeFiles(dir, { 'a.md': 'topic\n' });
    git(dir, ['commit', '-qam', 'topic 1']);
    writeFiles(dir, { 'b.md': 'topic b\n' });
    git(dir, ['commit', '-qam', 'topic 2']);
    git(dir, ['checkout', '-q', 'main']);
    writeFiles(dir, { 'a.md': 'main\n' });
    git(dir, ['commit', '-qam', 'main 1']);
    git(dir, ['checkout', '-q', 'topic']);
    expect(gitTry(dir, ['rebase', 'main']).status).not.toBe(0);
    const { repo } = await open(dir);
    expect(await repo.operation()).toMatchObject({ kind: 'rebase', oursLabel: 'main', theirsLabel: 'topic', step: { current: 1, total: 2 } });
    await repo.resolve('a.md', { take: 'theirs' });
    const r = await repo.continueOperation();
    expect(r).not.toBeNull();
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['log', '--format=%s', '-3']).split('\n')).toEqual(['topic 2', 'topic 1', 'main 1']);
    expect((await repo.snapshot()).head.branch).toBe('topic');
  });

  it('subscribes to a PAL watcher for .git/ events when one is passed', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    let emit: ((batch: { type: 'create' | 'update' | 'delete'; path: string }[]) => void) | null = null;
    let disposed = false;
    const watcher = {
      watch: async (o: { gitDir: boolean }, cb: typeof emit) => {
        expect(o.gitDir).toBe(true);
        emit = cb;
        return { dispose: () => (disposed = true) };
      },
    };
    const { repo } = await open(dir, { watcher: watcher as never });
    const changes: RepoChange[] = [];
    repo.onDidChange((e) => changes.push(e));
    await repo.refresh!();
    await new Promise((r) => setTimeout(r, 50));
    git(dir, ['branch', 'b2']);
    emit!([
      { type: 'create', path: '.git/refs/heads/b2' },
      { type: 'update', path: 'docs/a.md' },
    ]);
    await waitFor(() => changes.length === 1);
    expect(changes[0]!.kinds).toEqual(['refs']);
    repo.dispose();
    await new Promise((r) => setTimeout(r, 20));
    expect(disposed).toBe(true);
  });
});
