# D-60: GitEdit.md on the web reaches git hosts through our encrypted relay, with TLS in the browser

Status: Accepted · Date: 2026-12-13 · Amends: D-12 (transport), D-14 (web sign-in), D-15 (backend) · Refines: FR-REPO-03, NFR-07, NFR-08

## Context

The web version runs fully in the browser: the shared app, the editor and every domain package already avoid Node and
Electron, and the repository lives in OPFS (D-03, D-12). What a page cannot do is talk to the git host:

- github.com's git endpoints (`info/refs`, `git-upload-pack`, `git-receive-pack`) send no CORS headers (probed again on
  2026-12-10). Only `api.github.com` allows browsers.
- GitHub's token endpoint has no CORS either, PKCE still needs the client secret, and GitHub's browser sign-in support
  is paused. A page cannot turn a sign-in code into a token without a server that holds the secret.

The spec answered both with a same-origin **git proxy** and a **token exchange** on our server (D-14, D-15,
IMPLEMENTATION 3.10). Both work, but our server would see every document and every token in passing, even if it stores
and logs nothing. Using only `api.github.com` needs no server for documents, but the spec rejected it (IMPLEMENTATION
3.7: the Compare API stops at 300 files, rate limits, no offline history or merges).

The plan for the web version ("GitEdit.md on the web: what has to change", decided with the maintainer on 2026-12-13)
chose a third option, subject to a spike: run TLS in the browser and let our server forward only encrypted bytes.

## Decision

**Transport.** The web app reaches git hosts through **our own relay**, a WebSocket server that opens one TCP
connection per socket to an allow-listed host on port 443 and forwards bytes both ways (`apps/relay`). **TLS runs in
the browser**: rustls with ring and the Mozilla root list (webpki-roots), compiled to WebAssembly (`packages/tls`). The
relay therefore sees ciphertext only: it can read neither documents nor tokens. Real git stays: isomorphic-git (and the
spec's sparse layer, D-12) uses an HTTP/1.1 client over that TLS stream as its `http` plugin.

- **Protocol v1** (`packages/tls/src/relay-protocol.ts`): the client's first text frame names the host, port and its
  TLS build; the relay answers `open` with a flow control window or an error code and closes. Binary frames carry the
  TCP bytes. Browsers other than Chromium cannot pause reading a WebSocket, so the relay keeps at most `window` bytes
  (1 MiB) in flight and the client acknowledges what it consumed; towards the relay the client watches
  `bufferedAmount`. The host travels in the first message, not in the URL, so the hosting provider's logs never show
  it.
- **The relay is not an open proxy.** Only allow-listed hosts (github.com, gitlab.com, bitbucket.org, dev.azure.com,
  codeberg.org by default; LFS storage hosts are added with the LFS work) and port 443. The client's first TLS record
  must be a ClientHello whose server name is exactly the host it opened, without an encrypted ClientHello (and so must
  a second one after a HelloRetryRequest), so its TLS session cannot be for another site behind a shared front end (a
  CDN in front of an allowed host) (F58 review). The HTTP `Host` header inside the encrypted stream is out of its
  reach (domain fronting; the large front ends refuse it). It resolves the name itself,
  connects only to an address it resolved, and refuses private and reserved addresses: loopback, RFC 1918, carrier-grade
  NAT (100.64.0.0/10), link-local and cloud metadata, unique-local IPv6 (Railway's private network), multicast,
  documentation ranges and every IPv6 range that embeds IPv4 (mapped, NAT64, 6to4, Teredo). It checks the page's
  `Origin`, limits new connections per IP address (per /64 for IPv6) per minute and hour and open connections per
  address, with a coarser second level per IPv4 /24 and IPv6 /48, asks every new connection for a proof of work while
  more than half of its connections are in use, caps bytes (2 GiB) and time (30 minutes, 2 minutes idle) per
  connection, refuses TLS client builds with known
  bugs (`RELAY_DENIED_CLIENTS`), logs nothing and stores nothing. A deploy drains open connections before stopping
  (SIGTERM, `RELAY_DRAIN_MS`), so a push is not cut off. Companies can run the same relay themselves from a Docker image,
  with their own git server listed in `RELAY_PRIVATE_HOSTS` (which may resolve to private ranges, never to loopback,
  link-local or multicast addresses).
- **The TLS client** checks certificates against the Mozilla root list only (no system store in a browser), takes time
  and randomness from the browser (`Date.now()`, `crypto.getRandomValues()`), offers TLS 1.3 and 1.2 with rustls's safe
  defaults and ALPN `http/1.1`, and checks no revocation lists, like most TLS clients outside browsers: a distrusted
  root or a RustSec advisory means an app update. The WebAssembly build is committed (`packages/tls/wasm/`, 697 KB,
  292 KB gzipped), reproducible with the pinned toolchain (`pnpm --filter @gitedit/tls check:wasm`), so building the
  app needs no Rust.
- **Key exchange.** ring has no post-quantum key exchange, so connections use X25519. rustls's aws-lc-rs backend has
  X25519MLKEM768 but does not build for `wasm32-unknown-unknown` yet; the follow-up is adding the hybrid group to the
  ring provider with RustCrypto's pure-Rust `ml-kem`. Recorded traffic could be decrypted by a future quantum computer;
  that holds for most of today's HTTPS too, so it does not hold up the launch.

**Sign-in.** The web app signs in with **GitHub's device flow through the relay**, exactly as the desktop app does
(`github.com/login/device/code` and `login/oauth/access_token` are reached over the in-browser TLS): no client secret,
no token exchange on our side, and our server never sees a token. Personal access tokens work for every host. This
replaces the web half of D-14 (authorization code with PKCE through a stateless token exchange). Tokens are encrypted
with a non-extractable WebCrypto key in IndexedDB and used only in the repo worker (IMPLEMENTATION 3.10's threat model
still holds); the refresh token is kept only when the user picks "Stay signed in".

**Backend.** D-15's token exchange route is not built. Its same-origin git proxy is the **fallback** if the relay fails
in practice; then the start page's promise ("we cannot read the data that goes through our servers") must change.
Pull requests and other REST calls go straight to `api.github.com`, which allows CORS. The relay ships as a Docker image
on Railway like the other backends (D-22, D-23).

**What the first web version is** (decided with the plan, recorded here so the transport's scope is clear): no GitEdit
account; any HTTPS git host on the relay's list (GitHub with sign-in by code and pull requests, others by token); no AI
features (the web app invites people to install the desktop app for them); computer browsers only; local folder mode
experimental, Chromium only.

## Spike S-8 (2026-12-13)

| Check | How | Result |
| --- | --- | --- |
| rustls builds for WebAssembly | `cargo build --target wasm32-unknown-unknown`, rustls 0.23 with ring, wasm-bindgen | Builds; 697 KB, 292 KB gzipped; byte-identical rebuilds |
| Clone and push through the relay | `apps/relay/test/relay.test.ts`: isomorphic-git 1.45 over the WebAssembly TLS client, through the relay, to `git http-backend` behind TLS | Clone, commit and push pass; the server has the pushed commit |
| Bad certificates are refused | The same tests with an expired, a wrong-host and a self-signed certificate, and production roots against a test CA | All refused with a `tls-certificate` error that is not retried |
| A TLS-intercepting proxy is detected | The live spike run in a sandbox whose egress re-signs TLS with its own CA | Refused (`UnknownIssuer`), as intended |
| Flow control | 8 MB through a 64 KB window; a connection over its byte cap | Complete and correct; the capped connection ends with `limit-exceeded` |
| Relay hardening | Unit and integration tests: hosts, ports, private and mapped addresses, origin, rate limits, denied client builds | All refused as specified |
| github.com | `pnpm --filter @gitedit/relay spike:live` on the maintainer's Windows 11 PC (Node 24) | Depth-1 clone of tillwolff/gitedit.md (about 1,650 files) in 2.0 s and 4.6 s on two runs, peak memory 206 to 220 MB; TLS 1.3, `TLS13_AES_128_GCM_SHA256`, X25519, ALPN `http/1.1` |
| badssl.com | The same run | expired, wrong-host, self-signed and untrusted-root refused; TLS 1.2 hosts work (ECDHE with P-256); revoked.badssl.com connects, as expected without revocation checks |
| Device flow | The same run | `github.com/login/device/code` answers through the relay with a user code; completing a sign-in and pushing to github.com is checked with the maintainer separately (the push itself is covered by the local test) |

Open after the spike, each in its own task: a 5,000-page repository and memory use (isomorphic-git holds whole packs
in memory), browsers (Firefox and WebKit through Playwright), HTTP keep-alive (one TLS handshake per request today),
post-quantum key exchange, LFS hosts, an outside review of the relay and the TLS glue before the public relay opens,
and telling GitHub about the relay.

## Consequences

- Our servers never see documents or tokens, and the start page can say so. The trust root is the code we serve, so
  reproducible builds and the source link (AGPL) matter (phase 5 of the plan).
- We maintain security-sensitive code: the relay (it must never become an open proxy or a tunnel into its own network)
  and the glue around rustls (the HTTP/1.1 parser is our own; it is tested with fast-check on arbitrary splits and
  needs fuzzing). rustls itself is not ours to maintain, but its advisories are ours to ship.
- The relay cannot see paths or hosts' answers, so it cannot filter abuse by content; abuse is limited by host
  allow-list, rate limits and caps only. All web users share the relay's IP addresses towards GitHub, so anonymous
  reads of public repositories beyond small ones ask for a sign-in.
- Every git request costs a WebSocket and a TLS handshake through the relay; keep-alive is a follow-up.
- Repositories behind an IP allow-list or on a private network need a self-hosted relay.
- `packages/tls` needs Rust only to change the TLS client; everyone else uses the committed build.
