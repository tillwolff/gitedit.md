/**
 * The web app's checks worker (D-33): `@gitedit/checks` with the `@gitedit/spell` engine over the port to the tab's repo
 * worker that the page hands in with `attachHost`. English (US) ships with the app as static assets of the build,
 * fetched on first use; grammar (Harper, D-56) loads only when it is switched on.
 */
import { createRpc, fromWorker, type DomPortLike } from '@gitedit/rpc';
import { bundledDictionaryLoader, createChecksWorkerApi, loadHarperGrammar, type ChecksWorkerEvents } from '@gitedit/app/workers/core';
import enUsAffUrl from '@gitedit/spell/vendor/en-US/index.aff?url&no-inline';
import enUsDicUrl from '@gitedit/spell/vendor/en-US/index.dic?url&no-inline';

let emit: (event: string, payload: unknown) => void = () => {};
const api = createChecksWorkerApi({
  emit: (event, payload) => emit(event, payload),
  loadBundledDictionary: bundledDictionaryLoader({ 'en-US': { aff: enUsAffUrl, dic: enUsDicUrl } }),
  loadGrammar: loadHarperGrammar,
});
const rpc = createRpc<Record<string, never>, typeof api, Record<string, never>, ChecksWorkerEvents>(fromWorker(self as unknown as DomPortLike), api, {
  name: 'checks-worker',
});
emit = (event, payload) => rpc.emit(event as keyof ChecksWorkerEvents & string, payload as never);
