# @gitedit/relay

The encrypted relay for GitEdit.md on the web (D-60): a WebSocket server that opens one TCP connection per socket to
an allow-listed git host and forwards bytes both ways. The browser runs TLS itself (`@gitedit/tls`), so everything
that passes through is ciphertext: the relay cannot read documents or tokens. It logs nothing and stores nothing.
**Status: hardened and tested locally (F54); Docker image, Railway services (`relay`, `relay-beta`) and the deploy in
the release workflows are ready; the public relay opens with 0.17.0 (`WEB_DEPLOY`, docs/RELEASING.md "The web app
and the relay").**

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/relay.ts` | `createRelay(options)`: `/v1` WebSocket endpoint (protocol in `@gitedit/tls/protocol`), `/healthz`; host and port allow-list, the ClientHello check, own DNS resolution and public addresses only, origin check, rate limits and an hourly byte budget at two levels, byte, time and idle caps, an answer's end kept for a slow client after the git host closed (at most the idle timeout), refused connections cut after a second and capped, a 10 s limit for handshake headers and a total socket cap, optional proof of work and proof of work while busy, flow control window, denied client builds, draining `close(graceMs)` |
| `src/client-hello.ts` | `checkClientHello()`: the client's first TLS record must be a ClientHello naming exactly the host it opened, without an encrypted ClientHello, so its TLS session cannot be for another site behind the same front end (a CDN); `HandshakeGate`: holds the client's bytes until the server's first answer and checks a second ClientHello after a HelloRetryRequest the same way |
| `src/addresses.ts` | `isPublicAddress()`: private, reserved, link-local, unique-local, multicast and IPv4-embedding IPv6 ranges refused, IPv6 only in global unicast (2000::/3); `isPrivateHostAddress()`: what a private host may resolve to (never loopback, link-local or multicast); `clientKey()`: IPv6 clients by /64; `subnetKey()`: the second level, IPv4 /24 and IPv6 /48 |
| `src/rate-limit.ts` | New connections per minute and per hour, open connections and bytes per hour per key (`allows()` then `open()`, so both levels are checked before either counts; `addBytes()` for what a connection forwards); nothing persisted |
| `src/config.ts` | Settings from environment variables (below) |
| `src/main.ts` | Entry point: listens on `$PORT`, drains on SIGTERM (`RELAY_DRAIN_MS`, default 60 s) so a deploy does not cut off a push |
| `vite.build.config.ts`, `Dockerfile` | `pnpm --filter @gitedit/relay build` bundles everything into `dist/relay.mjs` (about 140 KB); the image is that file on `node:22-alpine`, as the `node` user, with a health check on `/healthz` |
| `test/` | Integration tests with a local HTTPS `git http-backend` and TEST-ONLY certificates (`test/fixtures/tls/make-certs.py`) |
| `spike/live.test.ts` | The live spike against github.com and badssl.com (`pnpm --filter @gitedit/relay spike:live`, never part of `pnpm test`) |

## Running your own relay

Companies can run the relay themselves, for example so their own GitLab or Gitea is reachable from the web app, or
so nobody outside their network is in the path. Each production release that deploys the web app publishes the image
as `ghcr.io/tillwolff/gitedit-relay:<version>` (and `:latest`; release.yml "Publish the relay image", F58).
Each published image has a signed build provenance attestation; before you run it, check that the Release workflow of
this repository built it (GitHub CLI):

```sh
gh attestation verify oci://ghcr.io/tillwolff/gitedit-relay:<version> --repo tillwolff/gitedit.md
```

Or build it from a checkout:

```sh
pnpm install
pnpm --filter @gitedit/relay build
docker build -t gitedit-relay apps/relay
docker run -d --name gitedit-relay -p 8080:8080 \
  -e RELAY_ALLOWED_ORIGINS=https://app.gitedit.md \
  -e RELAY_ALLOWED_HOSTS=github.com,git.example.com \
  -e RELAY_PRIVATE_HOSTS=git.example.com \
  gitedit-relay
```

Put it behind your HTTPS reverse proxy (browsers only open `wss://` from an `https://` page) and stop it with
`docker stop -t 75` so open connections can finish. Settings, all optional except the first:

| Variable | Default | What it does |
| --- | --- | --- |
| `RELAY_ALLOWED_ORIGINS` | (required) | Page origins of the web app, comma-separated |
| `RELAY_ALLOWED_HOSTS` | github.com, gitlab.com, bitbucket.org, dev.azure.com, codeberg.org | Git hosts the relay connects to (port 443). Setting it replaces the list |
| `RELAY_PRIVATE_HOSTS` | none | Hosts (also in `RELAY_ALLOWED_HOSTS`) that may resolve to private addresses, such as your own git server. Loopback, link-local (cloud metadata) and multicast addresses stay refused. They are resolved as written (the hosts file and search domains apply), public hosts as absolute names. Keep such a relay inside your network |
| `RELAY_PRIVATE_LOOPBACK` | off | `1`: private hosts may also resolve to loopback (the relay runs on the git server's own machine) |
| `RELAY_CLIENT_ADDRESS_HEADER` | none | The request header your proxy sets to the client's address, such as `x-real-ip` (Railway). It must be there once and hold exactly one IP address (with or without a port); other connections are refused. Only for a header the proxy overwrites when the client sends its own, or clients choose their address: check that on your deployment (for Railway its documentation names the header, and only its staff's forum answers say it is overwritten) |
| `RELAY_TRUST_PROXY` | off | `1`: the client address is the last `X-Forwarded-For` entry (with or without a port); connections without a readable one are refused. Only behind a proxy that appends the address it saw as the last entry (nginx's `$proxy_add_x_forwarded_for`). Set this or `RELAY_CLIENT_ADDRESS_HEADER`, never both, and check which one your proxy fills: every limit is per client address, so with the wrong one all clients share one limit, or choose their own address |
| `RELAY_PER_MINUTE`, `RELAY_PER_HOUR`, `RELAY_MAX_CONCURRENT` | 120, 2,000, 12 | New connections per minute and hour, open connections, per IPv4 address or IPv6 /64. Raise `RELAY_MAX_CONCURRENT` when many people share one address (an office behind one NAT) |
| `RELAY_BYTES_PER_HOUR` | 10 GiB | Bytes per hour per IPv4 address or IPv6 /64, both directions and all its connections together. Over it, each of its connections ends at its next byte and new ones are refused until the hour has passed. People behind one address share it |
| `RELAY_SUBNET_PER_MINUTE`, `RELAY_SUBNET_PER_HOUR`, `RELAY_SUBNET_MAX_CONCURRENT`, `RELAY_SUBNET_BYTES_PER_HOUR` | 8 times the above | The same per IPv4 /24 and IPv6 /48 |
| `RELAY_MAX_CONNECTIONS` | 2,000 | Open connections in total. Sockets in total, also those still in their handshake, are capped at four times this plus `RELAY_MAX_REFUSING`; a socket that sends no complete handshake within 10 s is closed (checked every second). Exposed directly rather than behind a proxy, also cap connections per address in your firewall |
| `RELAY_MAX_REFUSING` | 256 | Refused connections being told why at once; beyond it a bare HTTP 503 |
| `RELAY_MAX_BYTES`, `RELAY_MAX_DURATION_MS` | 2 GiB, 30 min | Per connection, both directions together |
| `RELAY_PROOF_OF_WORK_BITS` | off | 1 to 18: every connection first solves a SHA-256 puzzle of that many zero bits, against scripted abuse; tracks nobody. Each git request is a connection, so keep it low: 12 bits cost about 0.1 s per connection, 16 bits about 1 s (WebCrypto, measured in Node 22) |
| `RELAY_BUSY_PROOF_OF_WORK_BITS` | 16 | 0 to 18: the proof of work every new connection solves while more than half of `RELAY_MAX_CONNECTIONS` are in use, so a flood costs its sender while others still get in; `0` turns it off |
| `RELAY_DENIED_CLIENTS` | none | TLS client builds to refuse (prefixes of `build_id()`), after a TLS bug |
| `RELAY_DRAIN_MS` | 60000 | How long open connections may finish after SIGTERM |
| `PORT` | 8080 | Listening port |

The relay logs nothing about connections and stores nothing; it prints the port it listens on, and on an error nothing handled the error's kind and stack frames, never its message (which can hold an address), before it exits for Railway to restart it (`src/crash.ts`, restart policy `ALWAYS`). The hosting in front of it may log the WebSocket requests (on Railway: client address, time, `/v1`, status, user agent, duration, bytes), never the git host, which travels inside the connection; the privacy policy (apps/website/privacy.html, "The web app") says so.

## The live spike

```sh
pnpm --filter @gitedit/relay spike:live                    # badssl.com, clone tillwolff/gitedit.md, ask for a device code
SPIKE_SIGN_IN=1 SPIKE_PUSH_REPO=owner/name pnpm --filter @gitedit/relay spike:live   # also sign in and push a branch
SPIKE_LARGE_REPO=owner/name pnpm --filter @gitedit/relay spike:live                  # also clone a large repository
```

With `SPIKE_SIGN_IN=1` it prints a code to enter at github.com/login/device. With `SPIKE_PUSH_REPO` it pushes a commit
on `increment/relay-spike-<time>` (the repository's ruleset allows only `increment/` names) and deletes that branch
again. Results go to the console and `relay-spike-results.json` in the temp folder. It needs a network without TLS
interception: behind a proxy that re-signs TLS the client refuses every host (`UnknownIssuer`), as it should.

## Layering

A server app: `node:*`, `ws` and `@gitedit/tls/protocol`. The live spike also borrows GitHub's device flow from
`@gitedit/git/hosts`, which the desktop and web sign-ins share.

## Requirements

NFR-07, NFR-08 (no server reads documents or tokens). D-60, spike S-8.

## TODO

- [x] Relay with hardening, flow control and drain; tests
- [x] Live spike results from the maintainer's PC (D-60)
- [x] Dockerfile and Railway services in `.railway/railway.ts`, web deploys in the beta and release workflows (`pnpm ship:web`, behind `WEB_DEPLOY`)
- [x] Optional proof of work before a connection against scripted abuse; a coarser second rate-limit level (IPv6 /48)
- [x] Internal security review, part 1 (F58): ClientHello must name the opened host, IPv4 /24 level, proof of work while
  busy, clients gone while paused noticed, `X-Forwarded-For` with ports, private hosts never reach loopback or
  link-local, 256 KiB messages (the client sends at most 64 KiB frames), text frames counted, acks checked
- [x] Refused connections cut after a second and capped; close-delimited bodies cut without close_notify tested
- [x] Internal security review, round 3: the client address from the header the proxy sets (`RELAY_CLIENT_ADDRESS_HEADER`,
  `x-real-ip` on Railway), an answer delivered to its end on a slow connection (the relay waits for the client's
  acknowledgements after the git host closed, at most the idle timeout), warning alerts no longer open the ClientHello
  check, a byte budget per address and hour
- [x] Hardening after round 3: exits with a report without addresses on an error nothing handled, restarted every time
- [ ] On the first beta deployment, with a script: 13 connections from one machine (the 13th is refused), also when
  each sends its own `X-Real-IP`, `CF-Connecting-IP` and `X-Forwarded-For` (a client must not choose its address),
  while a second network still gets in; and a clone with the browser throttled to 1 Mbit/s
- [ ] The first public deployment (owner's go-ahead on 2026-12-19, with 0.17.0; no outside review)
- [x] Publish the image (GitHub Container Registry) so self-hosting needs no checkout (release.yml, F58; the owner makes the package public once)
- [x] Signed build provenance attestation for the published image (`actions/attest`, pushed to GHCR next to it)
- [ ] LFS storage hosts in the default allow-list (with the LFS work)
- [ ] Tell GitHub about the relay (the outside security review is not planned: the owner, 2026-12-19)
