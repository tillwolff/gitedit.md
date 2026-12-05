import { describe, expect, it } from 'vitest';
import { GitEditError, isGitEditError, type Watcher } from '@gitedit/platform';
import { createMemoryAppData, createMemoryFileSystem, createMemoryGitRepo, openWorkspace } from '../src/index';
import { docsRepo } from './edits-fixture';

/**
 * FR-REPO-09: a repository opens even when it cannot be watched. The Windows arm64 app shipped without its native
 * watcher (@parcel/watcher-win32-arm64), `watch()` rejected, and every repository failed to open: the app stayed on
 * Welcome without a word. Now the failure is reported and changes made outside GitEdit show on refresh.
 */
describe('a repository without a file watcher', () => {
  const failingWatcher = (err: unknown): Watcher => ({
    watch: async () => {
      throw err;
    },
  });

  it('opens, reports the watcher failure and picks up outside changes on refresh', async () => {
    const fs = createMemoryFileSystem(docsRepo());
    const git = createMemoryGitRepo(fs);
    await git.commitAll('initial');
    const errors: unknown[] = [];
    const unavailable = new GitEditError('UNSUPPORTED', 'File watching is not available (the native watcher could not be loaded).');
    const ws = await openWorkspace(
      { repoId: 'r1', fs, git, watcher: failingWatcher(unavailable), appData: createMemoryAppData() },
      { overrides: {}, onError: (e) => errors.push(e) },
    );
    await ws.idle();
    expect(errors).toEqual([unavailable]);
    expect(ws.tree.get().nodes.has('docs/outside.md')).toBe(false);

    fs.writeText('docs/outside.md', '# Written by another program\n');
    await ws.refresh();
    await ws.idle();
    expect(ws.tree.get().nodes.get('docs/outside.md')).toMatchObject({ title: 'Written by another program' });
    ws.dispose();
  });

  it('still fails when opening is cancelled', async () => {
    const fs = createMemoryFileSystem(docsRepo());
    const git = createMemoryGitRepo(fs);
    await git.commitAll('initial');
    const err = await openWorkspace(
      { repoId: 'r1', fs, git, watcher: failingWatcher(new GitEditError('CANCELLED', 'Cancelled.')), appData: createMemoryAppData() },
      { overrides: {}, onError: () => {} },
    ).catch((e: unknown) => e);
    expect(isGitEditError(err, 'CANCELLED')).toBe(true);
  });
});
