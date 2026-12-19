/**
 * The web app's markdown worker (IMPLEMENTATION 2.3, 3.5): `@gitedit/render` and the `@gitedit/diff` engines, with
 * repository images at `/repo-asset/…` (`repo-assets.ts`, answered by the service worker) instead of the desktop's
 * `gitedit-asset://` scheme. Warmed right after start (NFR-03).
 */
import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import { createMarkdownWorkerApi } from '@gitedit/app/workers/core';
import { repoAssetUrl } from '../repo-assets';

const api = createMarkdownWorkerApi({ assetUrl: repoAssetUrl });
createRpc(fromWorker(self as unknown as DomPortLike), api, { name: 'markdown-worker' });
setTimeout(() => void api.prewarm().catch((err: unknown) => console.warn('[gitedit] markdown worker prewarm failed', err)), 0);
