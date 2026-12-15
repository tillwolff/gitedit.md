import { isGitEditError, type RelPath, type RepoId } from '@gitedit/platform';
import { isRepoAssetRequest, type RepoAssetAnswer, type RepoAssetRequest } from './repo-assets';

/** The repo worker calls the page answers assets with (the real services' host connection). */
export interface AssetHost {
  readonly remote: {
    fsReadFile(repoId: RepoId, path: RelPath): Promise<Uint8Array>;
    gitReadBlob(repoId: RepoId, rev: string, path: RelPath): Promise<{ readonly bytes: Uint8Array }>;
  };
}

/** Reads one asset: the working tree's file, or git's at the revision. A file that is not there is a 404. */
export async function readRepoAsset(host: AssetHost, req: Pick<RepoAssetRequest, 'repoId' | 'rev' | 'path'>): Promise<RepoAssetAnswer> {
  try {
    const bytes =
      req.rev === 'worktree'
        ? await host.remote.fsReadFile(req.repoId as RepoId, req.path as RelPath)
        : (await host.remote.gitReadBlob(req.repoId as RepoId, req.rev, req.path as RelPath)).bytes;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return { ok: true, bytes: copy };
  } catch (err) {
    if (isGitEditError(err, 'NOT_FOUND', 'INVALID_REF', 'INVALID_PATH', 'OUTSIDE_WORKSPACE', 'NO_REPOSITORY')) return { ok: false, status: 404 };
    return { ok: false, status: 500 };
  }
}

/** The part of `navigator.serviceWorker` this uses. */
export interface ServiceWorkerContainerLike {
  addEventListener(type: 'message', l: (e: MessageEvent) => void): void;
  startMessages?(): void;
}

/**
 * Answers the service worker's asset requests (`repo-assets.ts`) for this tab from `host`. Only the service worker can
 * post on `navigator.serviceWorker`, and it asks only the page that requested the asset.
 */
export function serveRepoAssets(container: ServiceWorkerContainerLike, host: AssetHost): void {
  container.addEventListener('message', (e: MessageEvent) => {
    const port = e.ports[0];
    if (!port || !isRepoAssetRequest(e.data)) return;
    void readRepoAsset(host, e.data).then((answer) => port.postMessage(answer, answer.ok ? [answer.bytes.buffer] : []));
  });
  container.startMessages?.();
}
