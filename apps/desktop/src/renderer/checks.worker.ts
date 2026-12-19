/**
 * Desktop checks worker (IMPLEMENTATION 2.3, D-33): `@gitedit/checks` with the `@gitedit/spell` engine over the
 * worker's own host port (`host:checks-worker`, handed in with `attachHost`): pages, repo config, downloaded
 * dictionaries and the opt-in external link check. English (US) ships with the app: the pinned files of
 * `packages/spell/vendor/en-US` become static assets of the renderer build (`app://gitedit/assets/…`), fetched here
 * on first use. The workers cannot reach the network (security spec); dictionaries for other languages come from the
 * host.
 */
import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import { bundledDictionaryLoader, createChecksWorkerApi, loadHarperGrammar, type ChecksWorkerEvents } from '@gitedit/app/workers/core';
import enUsAffUrl from '@gitedit/spell/vendor/en-US/index.aff?url&no-inline';
import enUsDicUrl from '@gitedit/spell/vendor/en-US/index.dic?url&no-inline';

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
