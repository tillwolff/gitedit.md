/**
 * Integration tests against the design-matching fixture repository (tools/fixture-repo): branches, ahead/behind,
 * status, history with renames, the MergeStart preview, merge start, conflicts with index stages, resolve, continue,
 * abort, stashes by sha, an externally started merge and rebase (FR-GIT-14).
 */
import { readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CliRepo, CommitInfo } from '../src/index';
import { cleanupTempDirs, git, isolatedGitEnv, openRepo, tempDir, writeFiles } from './helpers/node';

interface Manifest {
  layout: { repo: string; remote: string };
  statusBar: { branch: string; ahead: number; behind: number };
  branches: {
    local: { name: string; sha: string; upstream: string | null; ahead: number; behind: number; current: boolean }[];
    remote: { name: string; sha: string }[];
  };
  tags: { name: string; annotated: boolean; sha: string }[];
  pageHistory: Record<string, { sha: string; subject: string; author: string; date: string; renamedFrom: string | null }[]>;
  workingTree: {
    staged: { path: string; status: string }[];
    unstaged: { path: string; status: string }[];
    untracked: { path: string }[];
    conflicted: { path: string; xy: string }[];
    stashes: { sha: string; subject: string }[];
  };
  merge: {
    from: string;
    into: string;
    fromSha: string;
    mergeBase: string;
    commitsToMerge: number;
    atHead?: { clean: boolean; cleanFiles: { path: string; status: string }[]; conflictedFiles: { path: string; conflicts: number }[] };
    inProgress?: { mergeHead: string };
  };
  edgeCases: { nonAsciiFileName: string[]; fileNameWithSpaces: string[] };
}

const fixtureModule = pathToFileURL(nodePath.resolve(__dirname, '../../../tools/fixture-repo/create.mjs')).href;

async function fixture(state: 'changes' | 'clean' | 'merge-ready' | 'merging'): Promise<Manifest> {
  isolatedGitEnv();
  const mod = (await import(/* @vite-ignore */ fixtureModule)) as { createFixture(dest: string, o: object): Promise<Manifest> };
  return mod.createFixture(nodePath.join(tempDir('gefx-'), 'f'), { state, force: true, quiet: true });
}

const repos: CliRepo[] = [];
afterAll(async () => {
  for (const r of repos) r.dispose();
  await cleanupTempDirs();
});
async function open(dir: string) {
  const r = await openRepo(dir);
  repos.push(r.repo);
  return r.repo;
}

describe('fixture --state changes', () => {
  let m: Manifest;
  let repo: CliRepo;
  beforeAll(async () => {
    m = await fixture('changes');
    repo = await open(m.layout.repo);
  });

  it('lists branches with upstreams and ahead/behind as the manifest says', async () => {
    const local = await repo.branches();
    expect(
      local.map((b) => ({
        name: b.name,
        sha: b.oid,
        upstream: b.upstream?.name ?? null,
        ahead: b.upstream?.ahead ?? 0,
        behind: b.upstream?.behind ?? 0,
        current: b.isCurrent,
      })),
    ).toEqual(m.branches.local.map((b) => ({ name: b.name, sha: b.sha, upstream: b.upstream, ahead: b.ahead, behind: b.behind, current: b.current })));
    const remote = (await repo.branches({ includeRemote: true })).filter((b) => b.kind === 'remote');
    expect(remote.map((b) => [b.name, b.oid])).toEqual(m.branches.remote.map((b) => [b.name, b.sha]));
    const tags = await repo.tags();
    expect(tags.map((t) => [t.name, t.annotated, t.target])).toEqual(m.tags.map((t) => [t.name, t.annotated, t.sha]));
  });

  it('snapshots the status bar facts', async () => {
    const s = await repo.snapshot();
    expect(s.head.branch).toBe(m.statusBar.branch);
    expect(s.upstream).toMatchObject({ ahead: m.statusBar.ahead, behind: m.statusBar.behind, remote: 'origin' });
    expect(s.operation).toBeNull();
    expect(s.locks).toEqual([]);
    expect(s.fingerprint).toMatch(/head:/);
  });

  it('reports the Changes board status', async () => {
    const st = await repo.status();
    const staged = st.filter((e) => e.kind === 'tracked' && e.index !== 'unmodified').map((e) => e.path);
    const unstaged = st.filter((e) => e.kind === 'tracked' && e.worktree !== 'unmodified').map((e) => e.path);
    const untracked = st.filter((e) => e.kind === 'untracked').map((e) => e.path);
    expect(staged.sort()).toEqual(m.workingTree.staged.map((e) => e.path).sort());
    expect(unstaged.sort()).toEqual(m.workingTree.unstaged.map((e) => e.path).sort());
    expect(untracked.sort()).toEqual(m.workingTree.untracked.map((e) => e.path).sort());
  });

  it('follows the deploy guide through its rename (History board)', async () => {
    for (const [path, expected] of Object.entries(m.pageHistory)) {
      const got: CommitInfo[] = [];
      for await (const c of repo.log({ paths: [path], follow: true })) got.push(c);
      expect(got.map((c) => c.oid)).toEqual(expected.map((e) => e.sha));
      expect(got.map((c) => c.author.name)).toEqual(expected.map((e) => e.author));
      expect(got.map((c) => c.author.date)).toEqual(expected.map((e) => e.date));
      // the commit that renamed the file shows the new path; older commits the old path
      let current = path;
      const paths = expected.map((e) => {
        const at = current;
        current = e.renamedFrom ?? current;
        return at;
      });
      expect(got.map((c) => c.pathAtCommit)).toEqual(paths);
    }
  });

  it('indexes paths with spaces and non-ASCII characters', async () => {
    const paths: string[] = [];
    for await (const e of repo.indexEntries('docs/style-guide')) paths.push(e.path);
    for (const p of [...m.edgeCases.nonAsciiFileName, ...m.edgeCases.fileNameWithSpaces]) expect(paths).toContain(p);
    const blob = await repo.readBlob('HEAD', m.edgeCases.nonAsciiFileName[0]!);
    expect(blob.bytes.length).toBeGreaterThan(0);
  });

  it("runs the repository's pre-commit hook (rejects conflict markers)", async () => {
    writeFiles(m.layout.repo, { 'docs/hooked.md': '<<<<<<< mine\na\n=======\nb\n>>>>>>> theirs\n' });
    await repo.stage(['docs/hooked.md']);
    await expect(repo.commit({ message: 'should fail' })).rejects.toMatchObject({
      code: 'HOOK_FAILED',
      details: expect.objectContaining({ hook: 'pre-commit' }),
    });
    await repo.unstage(['docs/hooked.md']);
    await repo.discard(['docs/hooked.md']);
  });
});

describe('fixture --state merge-ready (MergeStart, Merge)', () => {
  let m: Manifest;
  let repo: CliRepo;
  beforeAll(async () => {
    m = await fixture('merge-ready');
    repo = await open(m.layout.repo);
  });

  it('previews the merge without touching the repository (merge-tree --write-tree)', async () => {
    const before = await repo.snapshot();
    const preview = await repo.mergeTree('HEAD', m.merge.from);
    expect(preview.clean).toBe(false);
    expect(preview.incomingCommits).toBe(m.merge.commitsToMerge);
    expect(preview.mergeBase).toBe(m.merge.mergeBase);
    const atHead = m.merge.atHead!;
    expect(preview.changes.map((c) => [c.path, c.status]).sort()).toEqual(atHead.cleanFiles.map((f) => [f.path, f.status]).sort());
    expect(preview.conflicts.map((c) => [c.path, c.kind, c.hunks]).sort()).toEqual(
      atHead.conflictedFiles.map((f) => [f.path, 'both-modified', f.conflicts]).sort(),
    );
    expect(preview.messages.some((x) => x.includes('CONFLICT (content)'))).toBe(true);
    expect((await repo.snapshot()).fingerprint).toBe(before.fingerprint);
    // up to date in the other direction? main has nothing new from docs/deploy-guide's view once merged; here: 0 incoming from HEAD to HEAD
    const self = await repo.mergeTree('HEAD', 'HEAD');
    expect(self).toMatchObject({ clean: true, incomingCommits: 0, changes: [], conflicts: [] });
  });

  it('sets work aside by sha, starts the merge, resolves, aborts, restarts, continues and puts the work back', async () => {
    const dir = m.layout.repo;
    const stash = await repo.stashPush('before merging main', { includeUntracked: true });
    expect(stash).toMatchObject({ branch: 'docs/deploy-guide', gitEdit: true });
    expect(git(dir, ['rev-parse', 'refs/stash'])).toBe(stash!.oid);
    expect(await repo.status()).toEqual([]);
    const head = git(dir, ['rev-parse', 'HEAD']);

    const started = await repo.merge(m.merge.from);
    expect(started.outcome).toBe('conflicts');
    expect(started.conflicts.map((c) => c.path).sort()).toEqual(['docs/glossary.md', 'docs/guides/deploy.md']);
    const op = await repo.operation();
    expect(op).toMatchObject({ kind: 'merge', incoming: m.merge.fromSha, oursLabel: 'docs/deploy-guide', theirsLabel: 'main', startedByGitEdit: true });
    expect((await repo.snapshot()).operation?.kind).toBe('merge');

    // index stages 1/2/3 with oids and branch labels
    const conflicts = await repo.conflicts();
    for (const c of conflicts) {
      expect(c).toMatchObject({ kind: 'both-modified', oursLabel: 'docs/deploy-guide', theirsLabel: 'main' });
      expect(c.base?.oid).toBe(git(dir, ['rev-parse', `:1:${c.path}`]));
      expect(c.ours?.oid).toBe(git(dir, ['rev-parse', `:2:${c.path}`]));
      expect(c.theirs?.oid).toBe(git(dir, ['rev-parse', `:3:${c.path}`]));
      expect(c.ours?.oid).toBe(git(dir, ['rev-parse', `HEAD:${c.path}`]));
    }
    // FR-GIT-14: conflicting operations are blocked while the merge runs
    await expect(repo.checkout('main', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.pull({ strategy: 'merge' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.stashPush('x')).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.merge('main')).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.continueOperation()).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });

    await repo.abortOperation();
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await repo.status()).toEqual([]);

    await repo.merge(m.merge.from, { message: 'Merge branch main into docs/deploy-guide' });
    await repo.resolve('docs/glossary.md', { take: 'theirs' });
    expect(readFileSync(nodePath.join(dir, 'docs/glossary.md'), 'utf8')).toBe(git(dir, ['show', 'main:docs/glossary.md']) + '\n');
    const resolved = 'resolved by GitEdit\n';
    await repo.resolve('docs/guides/deploy.md', { content: new TextEncoder().encode(resolved) });
    expect(await repo.conflicts()).toEqual([]);
    const lines: string[] = [];
    const commit = await repo.continueOperation({ onOutput: (l) => lines.push(l) });
    expect(commit).not.toBeNull();
    expect(commit!.hooks.map((h) => h.name)).toContain('pre-commit');
    expect(git(dir, ['rev-list', '--parents', '-n1', 'HEAD']).split(' ')).toEqual([commit!.oid, head, m.merge.fromSha]);
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('Merge branch main into docs/deploy-guide');
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['show', 'HEAD:docs/guides/deploy.md'])).toBe('resolved by GitEdit');

    // put the set-aside work back (applies cleanly on top of main's backend.md), then drop it by sha
    await repo.stashApply!(stash!.oid);
    const st = await repo.status();
    expect(st.map((e) => e.path).sort()).toEqual(['docs/architecture/backend.md', 'docs/architecture/data-model.md']);
    await repo.stashDrop!(stash!.oid);
    expect(await repo.stashes()).toEqual([]);
  });
});

describe('fixture --state merging (started outside GitEdit, FR-GIT-14)', () => {
  let m: Manifest;
  let repo: CliRepo;
  beforeAll(async () => {
    m = await fixture('merging');
    repo = await open(m.layout.repo);
  });

  it('detects the merge, labels the sides by branch and blocks conflicting operations', async () => {
    const op = await repo.operation();
    expect(op).toMatchObject({
      kind: 'merge',
      incoming: m.merge.inProgress!.mergeHead,
      oursLabel: 'docs/deploy-guide',
      theirsLabel: 'main',
      startedByGitEdit: false,
    });
    expect(op!.message).toMatch(/^Merge branch 'main' into docs\/deploy-guide/);
    const conflicts = await repo.conflicts();
    expect(conflicts.map((c) => c.path).sort()).toEqual(m.workingTree.conflicted.map((c) => c.path).sort());
    const st = await repo.status();
    expect(st.filter((e) => e.kind === 'unmerged').map((e) => [e.path, e.conflict])).toEqual(m.workingTree.conflicted.map((c) => [c.path, 'both-modified']));
    await expect(repo.stashPush('x', { includeUntracked: true })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.checkout('main', { localChanges: 'stash' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.discard(['docs/glossary.md'])).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
  });

  it('resolves, continues with the merge message and applies the fixture stash by sha', async () => {
    const dir = m.layout.repo;
    const fixtureStash = m.workingTree.stashes[0]!;
    expect((await repo.stashes()).map((s) => s.oid)).toEqual([fixtureStash.sha]);
    await repo.resolve('docs/glossary.md', { take: 'ours' });
    await repo.resolve('docs/guides/deploy.md', { take: 'theirs' });
    const r = await repo.continueOperation();
    expect(r?.branch).toBe('docs/deploy-guide');
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe("Merge branch 'main' into docs/deploy-guide");
    expect(await repo.operation()).toBeNull();
    await repo.stashPop(fixtureStash.sha);
    expect((await repo.status()).some((e) => e.path === 'docs/architecture/data-model.md')).toBe(true);
    expect(await repo.stashes()).toEqual([]);
  });
});

describe('fixture --state clean: a rebase started outside GitEdit', () => {
  let m: Manifest;
  let repo: CliRepo;
  beforeAll(async () => {
    m = await fixture('clean');
    repo = await open(m.layout.repo);
  });

  it('detects the rebase with swapped labels and the step counter, blocks actions and aborts', async () => {
    const dir = m.layout.repo;
    const head = git(dir, ['rev-parse', 'HEAD']);
    const r = (await import('./helpers/node')).gitTry(dir, ['rebase', 'main']);
    expect(r.status).not.toBe(0);
    const op = await repo.operation();
    expect(op).toMatchObject({ kind: 'rebase', oursLabel: 'main', theirsLabel: 'docs/deploy-guide', startedByGitEdit: false });
    expect(op!.step!.current).toBeGreaterThanOrEqual(1);
    expect(op!.step!.total).toBeGreaterThanOrEqual(op!.step!.current);
    expect(op!.onto).toBe(git(dir, ['rev-parse', 'main']));
    const snap = await repo.snapshot();
    expect(snap.head.detached).toBe(true);
    expect(snap.operation?.kind).toBe('rebase');
    const conflicts = await repo.conflicts();
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0]).toMatchObject({ oursLabel: 'main', theirsLabel: 'docs/deploy-guide' });
    await expect(repo.checkout('main', { localChanges: 'carry' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.merge('main')).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await expect(repo.pull({ strategy: 'rebase' })).rejects.toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
    await repo.abortOperation();
    expect(await repo.operation()).toBeNull();
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    expect((await repo.snapshot()).head.branch).toBe('docs/deploy-guide');
  });
});
