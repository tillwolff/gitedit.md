import { createRpc, fromWorker, type DomPortLike, type Rpc } from '@gitedit/rpc';
import { trustedWorkerUrl } from '../lib/trusted';
import type { ChecksWorkerApi, ChecksWorkerEvents, MarkdownWorkerApi, WorkspaceWorkerApi, WorkspaceWorkerEvents } from './api';
import workspaceWorkerUrl from './workspace.worker.ts?worker&url';
import markdownWorkerUrl from './markdown.worker.ts?worker&url';
import checksWorkerUrl from './checks.worker.ts?worker&url';

/**
 * Starts the renderer workers (module workers, URLs through the `gitedit-worker` Trusted Types policy). The shell
 * hands each its host port (`attachHost`; the checks worker's purpose is `host:checks-worker`).
 */
export interface RendererWorkers {
  readonly workspace: Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents>;
  readonly markdown: Rpc<MarkdownWorkerApi>;
  /** The checks worker (D-33): checks rules and the spell engine, English (US) bundled. */
  readonly checks: Rpc<ChecksWorkerApi, ChecksWorkerEvents>;
  terminate(): void;
}

export function spawnWorkers(): RendererWorkers {
  const ws = new Worker(trustedWorkerUrl(workspaceWorkerUrl), { type: 'module', name: 'workspace' });
  const md = new Worker(trustedWorkerUrl(markdownWorkerUrl), { type: 'module', name: 'markdown' });
  const ck = new Worker(trustedWorkerUrl(checksWorkerUrl), { type: 'module', name: 'checks' });
  const workspace = createRpc<WorkspaceWorkerApi, Record<string, never>, WorkspaceWorkerEvents>(
    fromWorker(ws as unknown as DomPortLike),
    {},
    {
      name: 'renderer->workspace-worker',
    },
  );
  const markdown = createRpc<MarkdownWorkerApi>(fromWorker(md as unknown as DomPortLike), {}, { name: 'renderer->markdown-worker' });
  const checks = createRpc<ChecksWorkerApi, Record<string, never>, ChecksWorkerEvents>(
    fromWorker(ck as unknown as DomPortLike),
    {},
    { name: 'renderer->checks-worker' },
  );
  return {
    workspace,
    markdown,
    checks,
    terminate() {
      workspace.close();
      markdown.close();
      checks.close();
      ws.terminate();
      md.terminate();
      ck.terminate();
    },
  };
}

export type { ChecksWorkerApi, ChecksWorkerEvents, MarkdownWorkerApi, WorkspaceWorkerApi, WorkspaceWorkerEvents } from './api';
export type { AppHostApi, AppHostClient, AppHostEvents, HostFolderInspection } from './host';
