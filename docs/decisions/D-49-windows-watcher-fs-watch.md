# D-49: Node's fs.watch watches folders on Windows

Status: Accepted · Date: 2026-12-06 · Amends: the desktop watcher of IMPLEMENTATION 2.6 (`@parcel/watcher`)

## Context

The desktop host watches the working tree and the git dir(s) for changes (FR-REPO-09, IMPLEMENTATION 2.6, 3.8) with
`@parcel/watcher`. Its Windows backend frees a subscription in `unsubscribe()` while a `ReadDirectoryChangesW` read can
still be pending; when that read completes, it writes into freed memory and the process dies with an access violation
(`0xC0000005`). This is reported upstream (parcel-bundler/watcher#262) and not fixed in 2.6.0, the latest release.
It happens when a watch ends while files in the folder change: closing a repository or a window, or a worktree watch
ending during a build or a sync. In GitEdit that process is the host, which holds every file and git operation.

Running the test suites on Windows runners (D-47) made it visible: the Vitest workers that run the real services
crashed at the end of their test files with exit code 3221225477, although every test passed.

Node's `fs.watch(dir, { recursive: true })` uses libuv, which also uses `ReadDirectoryChangesW` on Windows but cancels a
pending read on close and keeps its buffer until the cancellation completes. It reports `rename` and `change` with a
file name relative to the folder, and no file name when the OS buffer overflowed.

## Decision

- On Windows, `createNodeWatcher` (`@gitedit/platform-node`) uses `createFsWatchBackend()`: a `WatchBackend` over
  Node's recursive `fs.watch`. `rename` becomes `create` when the path exists afterwards, else `delete`; `change`
  becomes `update` (a folder's own `change` is dropped); a report without a file name or a watcher error becomes an
  error, which the watcher already turns into `overflow`. Ignore globs are matched in JavaScript with `picomatch`
  (already used by `checks` and `workspace`), against the path and each of its folders.
- macOS and Linux keep `@parcel/watcher`. On Linux, Node's recursive watching is emulated in JavaScript and misses
  events; on macOS `@parcel/watcher` has no such crash. `@parcel/watcher` stays a dependency of the desktop app.
- The watcher tests run against the platform default (so against `fs.watch` on the Windows runners) and, on macOS,
  against the `fs.watch` backend as well.

## Consequences

- Closing a watch on Windows no longer crashes the host or test workers.
- A deleted or renamed folder is reported as one event for the folder, not one per entry below it. The workspace
  rescans on every structure change, so nothing below it is missed.
- Events in ignored folders (`node_modules`, `.git/objects`) reach JavaScript before they are dropped, where
  `@parcel/watcher` dropped them natively. A busy ignored folder costs some CPU, not correctness.
- Once `@parcel/watcher` fixes the bug, switching back is a one-line change in `createNodeWatcher`; the backend
  interface stays the same.
