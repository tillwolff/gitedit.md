import { describe, expect, it } from 'vitest';
import type { GitCapabilities, RepoLocation } from '@gitedit/git';
import type { RelPath, RepoId } from '@gitedit/platform';
import { createHostAppDataStore, createHostFileSystem, createHostRepo, createHostWatcher, type HostConnection } from '@gitedit/platform-electron/proxies';
import { validateHostCall } from '../src/host/validate';

/**
 * Contract between the renderer-side proxies (`@gitedit/platform-electron/proxies`, used by the workspace worker) and
 * the host's schema (`host/validate.ts`, NFR-07): every call a proxy makes, with every option it can pass, is one the
 * host accepts. A proxy that sends an option the schema does not know (or drops one it does) fails here instead of in
 * the running app.
 */

const REPO = 'repo-1' as RepoId;
const OID = 'a'.repeat(40);

/** Answers that keep the proxies' paging loops going exactly once. */
const ANSWERS: Record<string, unknown> = {
  fsWalk: { paths: ['docs/a.md'], cursor: null },
  fsReadMany: [],
  gitIndexEntries: { entries: [], cursor: null },
  gitListTree: { entries: [], cursor: null },
  gitLog: { items: [{ oid: OID }], cursor: null },
  gitReadBlobs: [],
  gitConflictMarkerSizes: [],
  watchStart: { watchId: 'w1' },
};

/** A host connection that validates every call as the host would for a renderer connection, and records it. */
function validatingHost() {
  const calls: { method: string; args: unknown[] }[] = [];
  const remote = new Proxy(
    {},
    {
      get:
        (_t, method: string) =>
        async (...args: unknown[]) => {
          validateHostCall(method, args);
          calls.push({ method, args });
          return ANSWERS[method];
        },
    },
  );
  const host: HostConnection = { remote: remote as HostConnection['remote'], on: (() => () => {}) as HostConnection['on'] };
  return { host, calls };
}

async function drain(iterable: AsyncIterable<unknown>) {
  for await (const _ of iterable);
}

describe('the platform-electron proxies speak the host’s schema (NFR-07)', () => {
  it('Repo: every method, with and without its options, passes validateHostCall', async () => {
    const { host, calls } = validatingHost();
    const repo = createHostRepo(host, REPO, { location: {} as RepoLocation, caps: {} as GitCapabilities });
    const signal = new AbortController().signal;
    const progress = () => {};
    const paths = ['docs/a.md'] as RelPath[];
    await repo.snapshot();
    await repo.operation();
    await repo.identity();
    await repo.config('merge.conflictStyle');
    await repo.status();
    await repo.status({ pathspec: paths, signal });
    await repo.stage(paths);
    await repo.unstage(paths);
    await repo.discard(paths);
    await repo.move('docs/a.md', 'docs/b.md');
    await repo.recordMoves([{ from: 'docs/a.md', to: 'docs/b.md' }]);
    await drain(repo.indexEntries());
    await drain(repo.indexEntries('docs'));
    await repo.resolve('HEAD');
    await repo.resolve('docs/a.md', { take: 'theirs' });
    await repo.resolve('docs/a.md', { content: new Uint8Array([1]) });
    await repo.resolve('docs/a.md', { delete: true });
    await repo.readBlob('HEAD', 'docs/a.md');
    await repo.readBlob('HEAD', 'docs/a.md', { filters: true });
    await drain(repo.readBlobs([OID], { signal }));
    await drain(repo.listTree('HEAD'));
    await drain(repo.listTree('HEAD', 'docs'));
    await drain(repo.log({ rev: 'HEAD', allRefs: true, order: 'topo', paths, follow: true, limit: 10, grep: 'fix', nameStatus: true, signal }));
    await drain(repo.log({}));
    await repo.logPage!({ limit: 50, cursor: 'c1', signal });
    await repo.diffTrees('HEAD~1', 'HEAD');
    await repo.diffTrees('HEAD~1', 'HEAD', { pathspec: paths, renames: true, numstat: true, signal });
    await repo.mergeBase('main', 'feature');
    await repo.countCommits('main', 'feature');
    await repo.blame!('HEAD', 'docs/a.md');
    await repo.commit({ message: 'Update', signoff: true, sign: 'config', amend: false, only: paths, signal, onOutput: progress });
    await repo.commit({ message: 'Update' });
    await repo.branches();
    await repo.branches({ includeRemote: true });
    await repo.tags();
    await repo.createBranch('feature');
    await repo.createBranch('feature', 'main');
    await repo.deleteBranch('feature');
    await repo.deleteBranch('feature', { force: true, withUpstream: true, removeWorktree: true, forceWorktree: true, signal });
    await repo.checkout('main', { localChanges: 'stash', signal });
    await repo.remotes();
    await repo.fetch();
    await repo.fetch({ remote: 'origin', prune: true, signal, onProgress: progress });
    await repo.pull({ strategy: 'rebase' });
    await repo.pull({ strategy: 'merge', remote: 'origin', override: true, signal, onProgress: progress });
    await repo.push({});
    await repo.push({ remote: 'origin', setUpstream: true, forceWithLease: true, branch: 'feature', signal, onProgress: progress });
    await repo.deleteRemoteBranch('feature');
    await repo.deleteRemoteBranch('feature', { signal, onProgress: progress });
    await repo.stashPush('Before pull');
    await repo.stashPush('Before pull', { includeUntracked: true });
    await repo.stashPop(OID);
    await repo.stashes();
    await repo.stashApply!(OID);
    await repo.stashDrop!(OID);
    await repo.mergeTree('main', 'feature');
    await repo.merge('feature');
    await repo.merge('feature', { message: 'Merge feature', signal });
    await repo.conflicts();
    await repo.conflictMarkerSizes!(paths);
    await repo.conflictMarkerSizes!(paths, { signal });
    await repo.restore!(paths, { source: 'HEAD', staged: true });
    await repo.remoteUrl!();
    await repo.remoteUrl!('origin');
    await repo.refresh!();
    await repo.pruneWorktrees!();
    await repo.continueOperation();
    await repo.continueOperation({ message: 'Merge', signal, onOutput: progress });
    await repo.abortOperation();
    // Regression: the proxy dropped `override` (the strategy the user chose for this one pull over their git settings, Q-18).
    expect(calls.filter((c) => c.method === 'gitPull').map((c) => c.args[2])).toEqual([
      { strategy: 'rebase' },
      { strategy: 'merge', remote: 'origin', override: true, signal },
    ]);
    // No callback crosses the connection: it is not structured-cloneable.
    const options = calls.flatMap((c) => c.args).filter((a): a is object => typeof a === 'object' && a !== null);
    expect(options.flatMap((o) => Object.values(o)).filter((v) => typeof v === 'function')).toEqual([]);
  });

  it('FileSystem, Watcher and AppDataStore: every method passes validateHostCall', async () => {
    const { host, calls } = validatingHost();
    const fs = createHostFileSystem(host, REPO);
    const signal = new AbortController().signal;
    const data = new Uint8Array([1]);
    await fs.stat('docs/a.md');
    await fs.statMany(['docs/a.md', '']);
    await fs.readFile('docs/a.md', { signal });
    await fs.readMany(['docs/a.md'], { maxBytes: 1024, signal });
    await fs.writeFile('docs/a.md', data, { mkdirp: true, ifMtime: 5 });
    await fs.writeFile('docs/a.md', data, { ifMtime: null });
    await fs.readDir('docs');
    await drain(fs.walk('', { includeDirs: true, ignore: () => false, signal }));
    await fs.mkdir('docs/new', { recursive: true });
    await fs.rename('docs/a.md', 'docs/b.md', { overwrite: true });
    await fs.remove('docs/b.md', { recursive: false, toTrash: true });
    await fs.trueCase!('docs/a.md');
    const sub = await createHostWatcher(host, REPO).watch({ ignore: ['**/node_modules/**'], gitDir: true }, () => {});
    sub.dispose();
    const store = createHostAppDataStore(host);
    await store.get('settings');
    await store.set('settings', { theme: 'dark' });
    await store.keys();
    await store.delete('settings');
    const draft = { repoId: REPO, path: 'docs/a.md' as RelPath, baseBlobOid: null, text: 'x', savedAt: 1, mode: 'source', lastEditBy: 'you' } as const;
    await store.drafts.put(draft as never);
    await store.drafts.get(REPO, 'docs/a.md');
    await store.drafts.list(REPO);
    await store.drafts.delete(REPO, 'docs/a.md');
    expect(calls.map((c) => c.method)).toContain('watchStop');
  });

  it('a path into the git directory or out of the repository never reaches the host through a proxy', async () => {
    const { host, calls } = validatingHost();
    const fs = createHostFileSystem(host, REPO);
    const repo = createHostRepo(host, REPO, { location: {} as RepoLocation, caps: {} as GitCapabilities });
    for (const bad of ['.git/config', 'docs/../../secret', 'docs/.GIT/hooks/pre-commit', 'C:/Windows/win.ini', '/etc/passwd', 'docs\\a.md', 'docs/.. ']) {
      await expect(fs.readFile(bad)).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      await expect(fs.writeFile(bad, new Uint8Array())).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
      await expect(repo.stage([bad])).rejects.toMatchObject({ code: 'OUTSIDE_WORKSPACE' });
    }
    expect(calls).toEqual([]);
  });
});
