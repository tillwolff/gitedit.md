/**
 * The structural-edit half through the real facade (`openWorkspace`): the default applier (`createEditApplier`), the
 * default link index and echo suppression while the watcher runs.
 */
import { describe, expect, it } from 'vitest';
import { buildSourceMap, parse } from '@gitedit/markdown';
import {
  createLinkIndex,
  createMemoryAppData,
  createMemoryFileSystem,
  createMemoryGitRepo,
  createMemoryWatcher,
  openWorkspace,
  type WorkspaceChange,
} from '../src/index';
import { docsRepo } from './edits-fixture';

describe('structural edits through openWorkspace', () => {
  it('plans, applies and undoes with the default applier; own writes are not reported as external changes', async () => {
    const fs = createMemoryFileSystem(docsRepo());
    const git = createMemoryGitRepo(fs);
    await git.commitAll('initial');
    const watcher = createMemoryWatcher(fs);
    const ws = await openWorkspace({ repoId: 'r1', fs, git, watcher, appData: createMemoryAppData() }, { overrides: {}, watch: { debounceMs: 10 } });
    await ws.idle();
    const seen: WorkspaceChange[] = [];
    ws.changes.subscribe((batch) => seen.push(...batch));
    const plan = await ws.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' });
    expect(plan.summary.linksRewritten).toBe(8);
    const applied = await ws.apply(plan);
    await ws.idle();
    expect(applied.message).toBe('Moved "Deploy to production" · 8 links in 6 files');
    expect(ws.tree.get().nodes.has('docs/runbooks/deploy.md')).toBe(true);
    expect(fs.readText('docs/README.md')).toContain('[Deploy](runbooks/deploy.md)');
    // the applier registered echoes for everything it wrote
    expect(seen.filter((c) => c.kind === 'content')).toEqual([]);
    await ws.undo(applied.id);
    await ws.idle();
    expect(ws.tree.get().nodes.has('docs/guides/deploy.md')).toBe(true);
    expect(fs.readText('docs/README.md')).toBe(docsRepo()['docs/README.md']);
    ws.dispose();
  });

  it('the default link index takes plain source maps (contract) and answers backlinks', () => {
    const ix = createLinkIndex();
    ix.update('docs/a.md', buildSourceMap(parse('[b](b.md)\n')));
    expect(ix.backlinks('docs/b.md').map((b) => b.from)).toEqual(['docs/a.md']);
    expect(ix.complete).toBe(false);
  });
});
