/// <reference types="node" />
/**
 * Own changes on a slow disk in the workspace worker (slow-disk audit, D-36): undoing a change that journal recovery
 * finished after a crash goes to the applier directly, not through the workspace facade, so the worker holds its
 * echoes itself. Every step taking longer than an echo's 5 s must not come back as changes made outside GitEdit.md.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { createEditApplier, openWorkspace } from '@gitedit/workspace';
import type { WorkspaceWorkerEvents } from '../../src/workers/api';
import { createWorkspaceWorkerApi } from '../../src/workers/workspaceCore';
import { createMemoryHost, REPO_ID, ROOT } from './harness';

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const FILES: Readonly<Record<RelPath, string>> = {
  '.gitedit/config.yml': CONFIG,
  'docs/README.md': '# Docs\n\n- [Setup](setup.md)\n',
  'docs/guide.md': '# Guide\n\nSee [the setup](setup.md).\n',
  'docs/setup.md': '# Setup\n\nThe setup.\n',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  vi.useRealTimers();
});

describe('own changes on a slow disk (slow-disk audit, D-36)', () => {
  it("undoing a change finished by journal recovery, each step slower than an echo's 5 s, is not reported back", async () => {
    // The echo registry reads the clock it was created with; timers stay real.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    const host = await createMemoryHost(FILES);
    // The last session crashed while renaming setup.md (links rewritten, the git index not yet updated).
    const ports = { repoId: REPO_ID, fs: host.fs, git: host.git, watcher: { watch: async () => ({ dispose() {} }) }, appData: host.appData };
    const crashed = await openWorkspace(ports, {
      overrides: {},
      watch: false,
      createApplier: (deps) =>
        createEditApplier(deps, {
          beforeStep: (step) => {
            if (step === 'index') throw Object.assign(new Error('power loss'), { crash: true });
          },
        }),
    });
    await crashed.idle();
    const edit = await crashed.plan({ kind: 'rename', target: 'docs/setup.md', newFileName: 'install.md', renameFile: true });
    await expect(crashed.apply(edit)).rejects.toThrow('power loss');
    crashed.dispose();

    const events: { event: keyof WorkspaceWorkerEvents; payload: unknown }[] = [];
    const errors: unknown[] = [];
    const api = createWorkspaceWorkerApi({
      emit: (event, payload) => void events.push({ event, payload }),
      host: host.connect(),
      watch: { debounceMs: 10, maxWaitMs: 40 },
      onError: (err) => void errors.push(err),
    });
    try {
      await api.registerRepository({ repoId: REPO_ID, rootPath: ROOT, fsCaps: host.fs.caps, gitCaps: host.git.caps });
      const opened = await api.open(REPO_ID, { overrides: {} });
      expect(opened.recovered).toHaveLength(1);
      await api.idle();
      await sleep(100);
      // Every step of the undo takes 6 s on this disk.
      const slow =
        <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
        async (...a: A) => {
          vi.setSystemTime(Date.now() + 6000);
          return f(...a);
        };
      const fs = host.fs;
      (fs as { writeFile: typeof fs.writeFile }).writeFile = slow(fs.writeFile.bind(fs));
      (fs as { rename: typeof fs.rename }).rename = slow(fs.rename.bind(fs));
      (fs as { remove: typeof fs.remove }).remove = slow(fs.remove.bind(fs));
      events.length = 0;
      const undone = await api.undo(opened.recovered[0]!.id);
      expect(undone.changedPaths).toContain('docs/setup.md');
      await sleep(150);
      await api.watcherIdle();
      expect(events.filter((e) => e.event === 'content-changed')).toEqual([]);
      expect(await host.fs.stat('docs/setup.md')).not.toBeNull();
      expect(errors).toEqual([]);
    } finally {
      api.dispose();
    }
  });
});
