# D-51: The app icon is the bare page, the beta's has a banner

Status: Accepted · Date: 2026-12-06 · Replaces: the app icon part of D-44

## Context

D-44 put the page mark at 62.5 % of a rounded tile for the app icon: a white page on a black tile for GitEdit.md, the
same inverted (a black page on a white tile) for GitEdit.md Beta (D-41). Installed on Windows, the tile looked like a
black square on the taskbar, Start menu and desktop, unlike the mark everywhere else. The product owner wants the mark
itself as the icon: a black page on a transparent background.

Windows does not switch the icons of an app installed outside the Store (our NSIS installer, not MSIX) with the theme:
its shortcuts, the Start menu and a pinned taskbar button show whatever icon the shortcut names, on a light and a dark
taskbar alike. The app itself can change its window icon and the icon its shortcuts name.

## Decision

- **GitEdit.md:** the bare page in black (`#0A0A0A`) on transparent. ".md" and the fold line between the page and its
  folded corner are white (`#FFFFFF`), so they read on any background. The page fills the icon edge to edge (`PAGE_BOX`
  in `apps/desktop/build/icons.mjs`, the square 1.5 to 22.5 of the mark's 24-unit box), like other apps' icons on the
  Windows taskbar; drawn in the whole 24-unit box (87.5 % of the icon, until 2026-12-09) it looked smaller than its
  neighbours. The Store's Start tiles and Apple's icon grid size the page the same way. `CUT_FILL_PATH` is what fills
  the cut-outs.
- **Dark taskbar:** while Windows' own mode is dark (`SystemUsesLightTheme` = 0; the app mode that `nativeTheme`
  reports is not the taskbar's), the inverted page (white page, black ".md" and fold, `build/dark/`) is used:
  - by the installer for the Start menu and desktop shortcuts it creates or keeps (`build/installer.nsh`
    `customInstall`), checked at install and on every update;
  - by the running app for its windows and for its own shortcuts (Start menu, desktop, pinned taskbar button; only
    those that start this executable), checked with `reg query` at start, on theme updates and when a window comes to
    the front (`src/main/window-icon.ts`).
  Shortcuts take the icon from `resources/icons/` (electron-builder `extraResources`), as they cannot point into
  `app.asar`. The installer file itself keeps the black page.
- **GitEdit.md Beta:** the same page with an orange (`#E8590C`) banner and "BETA" (Geist 700, as outlines) in white
  across the bottom of the page, below ".md"; `build/beta/dark/` is its dark-taskbar twin. The orange is the icon's own;
  the app's UI stays black and white (D-39).
- `@gitedit/ui`'s `AppIcon` draws the same paths (`dark`, `beta`); a test keeps them equal to `build/icons.mjs`.
- The website's touch icon keeps the tile (`apple-touch-icon.png`): iOS fills a transparent touch icon with black.

## Consequences

- After the mode changes, the shortcuts follow only once the app runs again, and Explorer may show the new icon only
  after it refreshes (a pinned button often only after the next sign-in). Packaging as MSIX would allow light and dark
  icons that Windows switches itself; the Microsoft Store package does that (D-53).
- Changing the icon means changing `build/icons.mjs` (and `AppIcon`) and running `node apps/desktop/build/icons.mjs`.
