/**
 * Desktop markdown worker (IMPLEMENTATION 2.3, 3.5): `@gitedit/render` (per-block cache, Shiki, KaTeX) and the
 * `@gitedit/diff` engines; images resolve to `gitedit-asset://`. Warmed right after start (NFR-03).
 */
import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import { createMarkdownWorkerApi } from '@gitedit/app/workers/core';

const api = createMarkdownWorkerApi();
createRpc(fromWorker(self as unknown as DomPortLike), api, { name: 'markdown-worker' });
setTimeout(() => void api.prewarm().catch((err: unknown) => console.warn('[gitedit] markdown worker prewarm failed', err)), 0);
