/** The service worker test scope (`scripts/vitest-sw-scope.ts`, #188) at the sandbox's origin. */
import { FakeCaches as SharedCaches, swRequest as requestAt, type SwRequestOptions } from '../../../scripts/vitest-sw-scope';

export { basic, offline, startWorker } from '../../../scripts/vitest-sw-scope';

export const ORIGIN = 'https://sandbox.example';

/** The Cache API in memory, at {@link ORIGIN}. */
export class FakeCaches extends SharedCaches {
  constructor() {
    super(ORIGIN);
  }
}

/** A request to {@link ORIGIN} as a service worker sees it. */
export const swRequest = (path: string, o?: SwRequestOptions): Request => requestAt(ORIGIN, path, o);
