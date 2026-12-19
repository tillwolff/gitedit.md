/**
 * The web app's workspace worker (IMPLEMENTATION 2.3): the shared worker logic of `@gitedit/app` over the port to the
 * tab's repo worker that the page hands in with `attachHost`, so file bytes go worker to worker.
 */
import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import { createWorkspaceWorkerApi, type WorkspaceWorkerEvents } from '@gitedit/app/workers/core';

let emit: (event: string, payload: unknown) => void = () => {};
const api = createWorkspaceWorkerApi({ emit: (event, payload) => emit(event, payload) });
const rpc = createRpc<Record<string, never>, typeof api, Record<string, never>, WorkspaceWorkerEvents>(fromWorker(self as unknown as DomPortLike), api, {
  name: 'workspace-worker',
});
emit = (event, payload) => rpc.emit(event as keyof WorkspaceWorkerEvents & string, payload as never);
