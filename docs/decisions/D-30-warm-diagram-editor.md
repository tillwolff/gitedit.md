# D-30: The warm draw.io editor and the start-up preload

Status: Accepted (amended 2026-10-16: when the preload runs) · Date: 2026-10-09 · Supersedes: D-27 ("One cold editor instance per open")

## Context

D-27 shipped one cold draw.io instance per open: every "Edit diagram" waited the 2–3 s boot. IMPLEMENTATION 3.9
("Lifecycle", "Start-up") plans a warm instance (opening in 45–65 ms) that is warmed up when the repository has
diagrams: on idle on the desktop, on the first hover or focus of an edit action on the web. The overlay's frame lives
inside a React dialog that unmounts on close. An iframe that leaves the document, or is re-inserted with plain DOM
calls, reloads, so the instance cannot simply be handed to the next dialog.

## Decision

- **`DrawioEditorPool` in `@gitedit/drawio/dom`** owns the editor instances; the overlay `acquire`s one into its slot
  and `release`s it in a layout effect's cleanup, before the slot leaves the document. The app keeps one pool per
  services instance (`packages/app/src/diagrams/editorPool.ts`).
- **Frames move with `Element.moveBefore()`** (state-preserving move, Chromium 133+, so Electron 44), between the
  overlay's slot and an offscreen parking host (`visibility:hidden`, `inert`, `aria-hidden`, laid out at about the
  overlay's size). Where `moveBefore` is missing (dev:web in other browsers, test DOMs) the pool falls back to one cold
  instance per open.
- **Nothing is sent to a parked frame.** draw.io focuses itself after a `load` and `inert` does not stop a frame from
  taking focus (seen in Electron: a reset load after closing moved focus out of the page editor). The diagram stays
  loaded until the next open's `load`, which also clears draw.io's undo history and closes its dialogs. The parking
  host hands focus back if a parked frame takes it anyway. Until its `load` answered, the overlay ignores the
  frame's events, so stale events from the previous diagram are not taken as changes.
- **Replaced, not reused,** after 50 opens, after a crash, or when the app theme changed (`dark` is a URL parameter).
  After a theme change a kept instance is rebooted in the background. An open editor follows a theme change at once
  (Q-36, `DrawioEditorPool.setDark`, amended 2026-12-07); the pool then knows the theme the instance shows.
- **Start-up preload, user setting `diagramEditorPreload` (default on)** (amended 2026-10-16; it first booted on idle in
  every shell). Only when the tree has diagram files and draw.io is bundled, and when depends on where the editor's
  frame runs (`DiagramService.editorIsolated`):
  - **Desktop: on idle.** The frame is its own site on the `gitedit-drawio://` scheme, so Chromium runs it in a
    renderer process of its own. `DiagramEditorPreload` boots the instance 1.5 s after the workspace tree has loaded
    (titles included) and then on idle.
  - **Web and dev:web: on the first hover or focus of an "Edit diagram" action** (`useWarmDiagramEditor`: the diagram
    viewer overlay, the diagram screen, the tree's context menu), while the pool holds no instance. dev:web serves
    draw.io on the app's own origin, and a same-origin (or same-process) frame boots on the page's main thread:
    draw.io's start-up script blocked it for 1.2–1.5 s, and keys typed meanwhile were held for up to about 1.8 s
    (measured in dev:web; it split one typing run into two undo steps in the page-edit e2e suite). Never on idle there.

  Turning the setting off drops a preloaded instance that was never opened. An instance the user opened stays warm
  either way: the setting only governs the boot before the first open. A theme change reboots a warm instance on idle
  on the desktop; where the frame is not isolated nothing boots in the background, not even for a theme change (the
  next open replaces an instance booted in the other theme).

## Consequences

- The first open after start-up and every later open take the warm path on the desktop. The Electron e2e suite
  measures a warm reopen of a few hundred ms end to end, against 2–3 s cold, and checks that the editor's frame runs in
  another OS process than the app's page (the condition for the idle boot).
- On the web and in dev:web the first open is warm only when the pointer or focus rested on "Edit diagram" long enough
  before the click; the boot then blocks the page right after that hover, when the user is about to click rather than
  type. The "Edit diagram" of a diagram inside the page editor does not warm yet. A web shell may set `editorIsolated`
  only where the browser gives every site a process of its own (Chromium on desktop, Firefox with Fission) and draw.io
  is served from a site of its own; Safari and Chromium on Android can keep a cross-site frame in the page's process.
- draw.io (about 50–100 MB) stays in memory for the session once preloaded or opened; users who mind can turn the
  preload off, which still leaves the instance warm after the first open.
- The overlay must keep releasing in a layout effect; moving that cleanup to a passive effect would reload the frame
  on every close.
- `apps/e2e/tests/electron/flows-diagram.spec.ts` covers the preload (and its own process), the reused frame and focus
  staying in the page after a close; `DiagramEditorPreload.test.tsx` and `useWarmDiagramEditor.test.tsx` in
  `packages/app` cover when each shell boots it.
