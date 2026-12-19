import { GitEditError } from '@gitedit/platform';

import init, { TlsClient, build_id, initSync } from '../wasm/gitedit_tls.js';

/**
 * Loads the TLS client (rustls in WebAssembly, `rust/`, D-60) once per realm. In the browser, pass the URL of
 * `wasm/gitedit_tls_bg.wasm` (Vite: `new URL('@gitedit/tls/wasm/gitedit_tls_bg.wasm', import.meta.url)`); in Node
 * (tests, the live spike) pass its bytes.
 */
let ready: Promise<void> | undefined;
let loaded = false;

export type TlsWasmSource = URL | string | ArrayBuffer | Uint8Array;

export function loadTls(source: TlsWasmSource): Promise<void> {
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    if (!loaded) {
      initSync({ module: source });
      loaded = true;
    }
    return Promise.resolve();
  }
  ready ??= init({ module_or_path: source }).then(() => {
    loaded = true;
  });
  return ready;
}

/** Throws unless {@link loadTls} has finished. */
export function assertTlsLoaded(): void {
  if (!loaded) throw new GitEditError('INTERNAL', 'The TLS client is not loaded yet (call loadTls first).');
}

/** The client's build, sent to the relay. */
export function tlsBuildId(): string {
  assertTlsLoaded();
  return build_id();
}

export { TlsClient };
