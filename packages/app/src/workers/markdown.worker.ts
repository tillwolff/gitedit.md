import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import { createMarkdownWorkerApi } from './markdownCore';

/**
 * Markdown worker entry (IMPLEMENTATION 2.3, 3.5): `@gitedit/render` (per-block cache, Shiki, KaTeX) and the
 * `@gitedit/diff` engines. The renderer is warmed right away (NFR-03: the first grammar compile is ~200 ms).
 */
const api = createMarkdownWorkerApi();
createRpc(fromWorker(self as unknown as DomPortLike), api, { name: 'markdown-worker' });
setTimeout(() => void api.prewarm().catch((err: unknown) => console.warn('[gitedit] markdown worker prewarm failed', err)), 0);
