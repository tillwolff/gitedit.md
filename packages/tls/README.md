# @gitedit/tls

Git over HTTPS from the browser for GitEdit.md on the web (D-60). github.com's git endpoints send no CORS headers, so
the web app reaches git hosts through our relay (`apps/relay`), which forwards bytes only. TLS runs here, in rustls
compiled to WebAssembly, so the relay sees ciphertext: it can read neither documents nor tokens. **Status: spike
(S-8): clone, push and certificate checks work against a local git server; the live check against github.com is in
`apps/relay/spike`.**

## Responsibilities

| File | What it holds |
| --- | --- |
| `rust/` | The TLS client crate: rustls 0.23 with ring and webpki-roots (Mozilla's list), a synchronous `TlsClient` state machine (`push_ciphertext`, `take_plaintext`, `write_plaintext`, `take_ciphertext`), time from `Date.now()`, randomness from `crypto.getRandomValues()` |
| `wasm/` | The committed build (wasm-bindgen, `--target web`): `gitedit_tls_bg.wasm` (697 KB, 292 KB gzipped) and its glue |
| `wasm/THIRD-PARTY-NOTICES.txt` | The licence texts of the Rust crates inside the build (`scripts/crate-notices.mjs`, written with it); the web app serves them with its own notices |
| `scripts/build-wasm.mjs` | `pnpm --filter @gitedit/tls build:wasm` rebuilds `wasm/`; `check:wasm` rebuilds into a temporary folder and fails when the committed files differ |
| `src/wasm.ts` | `loadTls(source)`: loads the WebAssembly module once (a URL in the browser, bytes in Node) |
| `src/relay-protocol.ts` | The relay's wire protocol v1 (also imported by the relay as `@gitedit/tls/protocol`), with the optional proof of work (`solveChallenge()`, WebCrypto SHA-256) |
| `src/relay-socket.ts` | `connectRelay()`: the WebSocket client of the protocol, with flow control (acks towards the relay, `bufferedAmount` towards the host), the proof of work when the relay asks for it, and the relay's errors as `GitEditError`s |
| `src/tls-stream.ts` | `connectTls()`: a TLS connection over a byte transport; certificate errors reject with `NETWORK`, `details.reason: 'tls-certificate'`, not retryable |
| `src/http1.ts` | A strict, incremental HTTP/1.1 client (one request per connection): request serialization with header checks, response heads, `Content-Length`, chunked and close-delimited bodies |
| `src/client.ts` | `createRelayHttp()`: requests with redirects inside the allowed hosts, a `fetch` for sign-in (the device flow), and `git`, isomorphic-git's `http` plugin |

## Layering

Domain package: depends only on `@gitedit/platform`; no DOM and no `node:*` (enforced by oxlint). It needs
`WebSocket`, `TextEncoder` and WebAssembly, which browsers, workers and Node 22 provide. isomorphic-git is not a
dependency: the plugin is structural.

## Building the TLS client

Only needed when `rust/` changes. Needs Rust (`rust/rust-toolchain.toml` pins 1.97.0 and the wasm32 target), clang
(ring compiles a few C and assembly files for wasm32) and `cargo install wasm-bindgen-cli --version 0.2.130 --locked`.
Then `pnpm --filter @gitedit/tls build:wasm` and commit `wasm/`. The build is byte-for-byte reproducible with the
pinned toolchain on Linux (Ubuntu 24.04 and its clang 18, where the committed build is made; on Windows use WSL): it
maps the cargo registry and the crate to fixed paths, so neither the builder's home folder nor the checkout's place
ends up in the panic messages. The Tests workflow rebuilds it and compares (job "TLS WebAssembly matches its source").

## Requirements

FR-REPO-03 (sign-in and clone on the web), NFR-07 (tokens never leave the browser unencrypted), NFR-08 (no server
reads documents). D-60, spike S-8 (IMPLEMENTATION 7.1).

## TODO

- [x] rustls in WebAssembly, relay protocol, flow control, HTTP/1.1 client, isomorphic-git plugin, sign-in fetch
- [x] Tests: HTTP parser properties (`test/http1.test.ts`); clone, push, bad certificates and flow control through the
      relay (`apps/relay/test/relay.test.ts`)
- [x] Live spike on the maintainer's PC: github.com clone, badssl.com, device code (2026-12-13)
- [ ] A completed device flow sign-in and a push to github.com through the relay
- [ ] Browsers: the same flow in Chromium, Firefox and WebKit (Playwright), memory on a 5,000-page repository
- [ ] HTTP keep-alive (one TLS handshake per request today)
- [x] Internal security review, part 1 (F58): request bodies in 64 KiB frames (pushes over 1 MiB), 16 KiB plaintext
  slices, one timeout for the relay's answer and the handshake, one read at a time and reads after our own close cancelled, interim 1xx answers
  skipped, header values with control characters refused, error bodies read (up to 1 MiB) and their connections closed
- [ ] Post-quantum key exchange (X25519MLKEM768 on ring with RustCrypto's `ml-kem`)
- [ ] Fuzz the HTTP/1.1 parser (an outside review of the TLS glue is not planned: the owner, 2026-12-19)
- [x] `check:wasm` in CI on a runner with Rust (Tests workflow, Ubuntu 24.04, F58)
