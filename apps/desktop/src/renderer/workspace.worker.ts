/**
 * Desktop workspace worker (IMPLEMENTATION 2.3): the shared worker logic of `@gitedit/app` with the host proxies of
 * `@gitedit/platform-electron` (file system, watcher, git `Repo`, app data) over the worker's own host MessagePort,
 * which the renderer hands in with `attachHost` (file bytes never cross the renderer main thread).
 */
import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import { createWorkspaceWorkerApi, type WorkspaceWorkerEvents } from '@gitedit/app/workers/core';
import { createPageParser, spawnParseWorker } from '@gitedit/app/workers/parse';
import { createHostAppDataStore, createHostFileSystem, createHostRepo, createHostWatcher, type HostConnection } from '@gitedit/platform-electron/renderer';

let emit: (event: string, payload: unknown) => void = () => {};
const api = createWorkspaceWorkerApi({
  emit: (event, payload) => emit(event, payload),
  // Pages are parsed for the indexes in a worker of this worker's own, ended when one takes too long (R3-15, #186).
  pages: createPageParser({ spawn: spawnParseWorker }),
  createPorts(host, repo) {
    const h = host as unknown as HostConnection;
    const location = repo.location ?? { root: repo.rootPath, gitDir: '', commonDir: '', isBare: false, isLinkedWorktree: false, objectFormat: 'sha1' as const };
    return {
      repoId: repo.repoId,
      fs: createHostFileSystem(h, repo.repoId, repo.fsCaps),
      git: createHostRepo(h, repo.repoId, { location, caps: repo.gitCaps }),
      watcher: createHostWatcher(h, repo.repoId),
      appData: createHostAppDataStore(h),
    };
  },
});
const rpc = createRpc<Record<string, never>, typeof api, Record<string, never>, WorkspaceWorkerEvents>(fromWorker(self as unknown as DomPortLike), api, {
  name: 'workspace-worker',
});
emit = (event, payload) => rpc.emit(event as keyof WorkspaceWorkerEvents & string, payload as never);
