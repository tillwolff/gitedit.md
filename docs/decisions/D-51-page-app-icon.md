# D-51: The app icon is the bare page, the beta's has a banner

Status: Accepted · Date: 2026-12-06 · Replaces: the app icon part of D-44

## Context

D-44 put the page mark at 62.5 % of a rounded tile for the app icon: a white page on a black tile for GitEdit.md, the
same inverted (a black page on a white tile) for GitEdit.md Beta (D-41). Installed on Windows, the tile looked like a
black square on the taskbar, Start menu and desktop, unlike the mark everywhere else. The product owner wants the mark
itself as the icon: a black page on a transparent background.

Windows gives an app installed outside the Store (our NSIS installer, not MSIX) one icon for every theme: its
shortcuts, the Start menu and a pinned taskbar button show the same icon on a light and a dark taskbar. Only the running
app can change its own window icon.

## Decision

- **GitEdit.md:** the bare page in black (`#0A0A0A`) on transparent. ".md" and the fold line between the page and its
  folded corner are white (`#FFFFFF`), so they read on any background; the page's 24-unit box fills the icon (the page
  covers 87.5 % of it). `CUT_FILL_PATH` in `apps/desktop/build/icons.mjs` is what fills the cut-outs.
- **Dark taskbar:** the running app's windows switch to the inverted page (white page, black ".md" and fold,
  `build/dark/`) while Windows' own mode is dark (`SystemUsesLightTheme` = 0, read with `reg query`; the app mode that
  `nativeTheme` reports is not the taskbar's), checked at start, on theme updates and when a window comes to the front
  (`src/main/window-icon.ts`). Shortcuts, the Start menu, a pinned button and the installer keep the black page.
- **GitEdit.md Beta:** the same page with an orange (`#E8590C`) banner and "BETA" (Geist 700, as outlines) in white
  across the bottom of the page, below ".md"; `build/beta/dark/` is its dark-taskbar twin. The orange is the icon's own;
  the app's UI stays black and white (D-39).
- `@gitedit/ui`'s `AppIcon` draws the same paths (`dark`, `beta`); a test keeps them equal to `build/icons.mjs`.
- The website's touch icon keeps the tile (`apple-touch-icon.png`): iOS fills a transparent touch icon with black.

## Consequences

- On a dark taskbar a pinned or not yet started GitEdit.md shows mostly its white ".md" and fold. Packaging as MSIX
  would allow real light and dark icons; not planned.
- Changing the icon means changing `build/icons.mjs` (and `AppIcon`) and running `node apps/desktop/build/icons.mjs`.
