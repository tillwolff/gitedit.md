# @gitedit/relay

The encrypted relay for GitEdit.md on the web (D-60): a WebSocket server that opens one TCP connection per socket to
an allow-listed git host and forwards bytes both ways. The browser runs TLS itself (`@gitedit/tls`), so everything
that passes through is ciphertext: the relay cannot read documents or tokens. It logs nothing and stores nothing.
**Status: spike (S-8), hardened and tested locally; Docker image and Railway service come with the read-only web app
(phase 2).**

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/relay.ts` | `createRelay(options)`: `/v1` WebSocket endpoint (protocol in `@gitedit/tls/protocol`), `/healthz`; host and port allow-list, own DNS resolution and public addresses only, origin check, rate limits, byte, time and idle caps, flow control window, denied client builds, draining `close(graceMs)` |
| `src/addresses.ts` | `isPublicAddress()`: private, reserved, link-local, unique-local, multicast and IPv4-embedding IPv6 ranges refused; `clientKey()`: IPv6 clients by /64 |
| `src/rate-limit.ts` | New connections per minute and per hour, open connections per client key; nothing persisted |
| `src/config.ts` | Settings from environment variables (`RELAY_ALLOWED_ORIGINS`, `RELAY_ALLOWED_HOSTS`, `RELAY_PRIVATE_HOSTS`, `RELAY_DENIED_CLIENTS`, `RELAY_TRUST_PROXY`, limits) |
| `src/main.ts` | Entry point: listens on `$PORT`, drains on SIGTERM (`RELAY_DRAIN_MS`, default 60 s) so a deploy does not cut off a push |
| `test/` | Integration tests with a local HTTPS `git http-backend` and TEST-ONLY certificates (`test/fixtures/tls/make-certs.py`) |
| `spike/live.test.ts` | The live spike against github.com and badssl.com (`pnpm --filter @gitedit/relay spike:live`, never part of `pnpm test`) |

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

A server app: `node:*`, `ws` and `@gitedit/tls/protocol`. The live spike also borrows the desktop app's device flow
(`apps/desktop/src/main/github-device-flow.ts`), which moves to a shared package with the web app's sign-in.

## Requirements

NFR-07, NFR-08 (no server reads documents or tokens). D-60, spike S-8.

## TODO

- [x] Relay with hardening, flow control and drain; tests
- [ ] Live spike results from the maintainer's PC (D-60)
- [ ] Dockerfile and a Railway service in `.railway/railway.ts` (phase 2), web deploys in the beta and release workflows
- [ ] Optional proof-of-work before a connection against scripted abuse; a coarser second rate-limit level (IPv6 /48)
- [ ] LFS storage hosts in the default allow-list (with the LFS work)
- [ ] Outside security review before the public relay opens; tell GitHub about the relay
