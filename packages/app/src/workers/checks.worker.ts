import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
// English (US) ships with the app (FR-CHECK-13, D-33): the pinned files of packages/spell/vendor as static assets
// (fetched at build time by @gitedit/spell's `ensureDictionaries`; never inlined, they are ~550 KB).
import enUsAffUrl from '@gitedit/spell/vendor/en-US/index.aff?url&no-inline';
import enUsDicUrl from '@gitedit/spell/vendor/en-US/index.dic?url&no-inline';
import type { ChecksWorkerEvents } from './api';
import { bundledDictionaryLoader, createChecksWorkerApi, loadHarperGrammar } from './checksCore';

/**
 * Checks worker entry (IMPLEMENTATION 2.3, D-33): `@gitedit/checks` with the `@gitedit/spell` engine over the host port
 * the renderer hands in with `attachHost`. The logic lives in `checksCore.ts` (tested in-process).
 */
let emit: (event: string, payload: unknown) => void = () => {};
const api = createChecksWorkerApi({
  emit: (event, payload) => emit(event, payload),
  loadBundledDictionary: bundledDictionaryLoader({ 'en-US': { aff: enUsAffUrl, dic: enUsDicUrl } }),
  // Grammar (FR-CHECK-22, D-56): Harper and its WebAssembly binary (a static asset of the build, ~20 MB) are loaded
  // only when "Check grammar and style" is on and a page has English prose to check.
  loadGrammar: loadHarperGrammar,
});
const rpc = createRpc<Record<string, never>, typeof api, Record<string, never>, ChecksWorkerEvents>(fromWorker(self as unknown as DomPortLike), api, {
  name: 'checks-worker',
});
emit = (event, payload) => rpc.emit(event as keyof ChecksWorkerEvents & string, payload as never);
