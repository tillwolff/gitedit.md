import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import type { WorkspaceWorkerEvents } from './api';
import { createWorkspaceWorkerApi } from './workspaceCore';
import { createPageParser, spawnParseWorker } from './parseSpawn';

/**
 * Workspace worker entry (IMPLEMENTATION 2.3): `@gitedit/workspace` and the quick-open index over the host port the
 * renderer hands in with `attachHost`. The logic lives in `workspaceCore.ts` (tested in-process).
 */
let emit: (event: string, payload: unknown) => void = () => {};
const api = createWorkspaceWorkerApi({
  emit: (event, payload) => emit(event, payload),
  // Pages are parsed for the indexes in a worker of this worker's own, ended when one takes too long (R3-15, #186).
  pages: createPageParser({ spawn: spawnParseWorker }),
});
const rpc = createRpc<Record<string, never>, typeof api, Record<string, never>, WorkspaceWorkerEvents>(fromWorker(self as unknown as DomPortLike), api, {
  name: 'workspace-worker',
});
emit = (event, payload) => rpc.emit(event as keyof WorkspaceWorkerEvents & string, payload as never);
