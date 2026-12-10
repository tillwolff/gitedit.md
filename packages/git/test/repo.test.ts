import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { INDEX_REV, WORKTREE_REV, type CommitInfo } from '../src/index';
import { git, initRepo, tempDir, writeFiles } from './helpers/node';
import { open, dec, useRepoCleanup } from './helpers/repo';

useRepoCleanup();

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
    // A key the check rejects takes linear time, not quadratic (CodeQL js/polynomial-redos).
    await expect(repo.config(`0.${'.'.repeat(200_000)}\n`)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
