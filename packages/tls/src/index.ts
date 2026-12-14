/**
 * @gitedit/tls: git over HTTPS from the browser through GitEdit.md's encrypted relay (D-60). TLS runs here, in
 * rustls compiled to WebAssembly (`rust/`, built by `pnpm --filter @gitedit/tls build:wasm`), so the relay
 * (`apps/relay`) forwards only ciphertext. Domain package: no DOM, no Node; it needs `WebSocket`, `TextEncoder` and
 * WebAssembly, which browsers, workers and Node 22 all have.
 */
export * from './client';
export * from './http1';
export * from './relay-protocol';
export * from './relay-socket';
export * from './tls-stream';
export { loadTls, tlsBuildId, type TlsWasmSource } from './wasm';
