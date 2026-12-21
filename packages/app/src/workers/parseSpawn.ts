import { trustedWorkerUrl } from '../lib/trustedWorker';
import type { ParseWorkerLike } from './parseGuard';
import parseWorkerUrl from './parse.worker.ts?worker&url';

/**
 * `@gitedit/app/workers/parse`: starts a parse worker (R3-15, #186) for `createPageParser`. The main thread and the
 * workspace worker each start their own (the workspace worker's is nested in it), so a page opened by the user never
 * waits behind the indexing of a repository. Kept apart from `spawn.ts`, whose other worker URLs a worker must not
 * bundle.
 */
export function spawnParseWorker(): ParseWorkerLike {
  return new Worker(trustedWorkerUrl(parseWorkerUrl), { type: 'module', name: 'parse' }) as unknown as ParseWorkerLike;
}

export { createPageParser, localPageParser, type PageParser, type PageParserOptions, type ParseWorkerLike } from './parseGuard';
