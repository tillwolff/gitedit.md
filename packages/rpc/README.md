# @gitedit/rpc

Typed RPC between the renderer, workers, the Electron main process and the host utility process, built on
[birpc](https://github.com/antfu-collective/birpc). **Status: implemented and tested.**

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/endpoints.ts` | `RpcEndpoint` adapters: `fromMessagePort` (DOM), `fromWorker`, `fromNodePort` (worker_threads), `fromElectronPort` (`MessagePortMain`), `fromElectronParentPort` (utilityProcess), `createLoopbackPair` (tests) |
| `src/rpc.ts` | `createRpc<Remote, Local>(endpoint, local, { name, timeout, validate })` returning `{ remote, notify, emit, on, closed, onClose, close }`; `transfer(value, transferables)` |
| `src/switchable.ts` | `createSwitchableRpc({ name, waitMs })`: one connection over the rpcs attached one after another (B3: the desktop host restarted after a crash). Calls go to the open rpc or wait for the next `attach` (30 s, an AbortSignal, or `fail`); listeners stay across rpcs; `onDisconnect`, `onReconnect`; calls running when an rpc closed are not sent again |
| `src/index.ts` | `PingApi`, `PingResult`, `createPingHandler` (the smoke-test API every process exposes) |

Behaviour:

- **Errors** cross the boundary as `SerializedError` and are revived as `GitEditError` with the same `code`,
  `retryable` and `details`.
- **Cancellation:** an `AbortSignal` anywhere in the arguments is replaced by a marker; aborting on the caller side
  aborts the revived signal on the callee side (`$abort` event). Signals are released when the call settles.
- **Transfer:** wrap `ArrayBuffer`s or ports with `transfer()` to move instead of copy.
- **Events:** `emit(name, payload)` / `on(name, handler)` for push notifications (watcher events, progress).
- **Validation:** `validate(method, args)` runs before every incoming call; the host uses it to reject calls from
  untrusted callers or with bad arguments.
- No default timeout (git operations can take minutes); pass `timeout` explicitly where it makes sense.

## Layering

Depends on `@gitedit/platform` and `birpc`. Endpoint adapters accept structural types, so the package needs neither
Electron nor DOM typings at runtime.

## Requirements

Supports NFR-03 (work off the main thread), NFR-07 (validated host boundary) and the cancellation convention of
IMPLEMENTATION 2.5. IMPLEMENTATION 2.3 "Processes and threads".

## TODO

- [x] Endpoints, typed calls, errors, cancellation, transfer, events, validation
- [x] Tests (`test/rpc.test.ts`)
- [x] Switchable connections for a restarted host (B3, `test/switchable.test.ts`)
- [ ] Optional: async-iterable streaming helper if paged host APIs prove too chatty

## Tests

`pnpm --filter @gitedit/rpc test` or `pnpm vitest --project rpc`.
