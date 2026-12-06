# D-44: The logo is our own page tile

Status: Accepted; app icon superseded by D-51 · Date: 2026-12-05 · Replaces: the Git-logo mark of the Logos board

## Context

GitEdit.md's mark was the Git logo by Jason Long (CC BY 3.0): black or white, on a rounded tile, with ".md" next to it
in the lockup. CC BY asked for a credit wherever the mark was shown (Help / About, `build/ATTRIBUTION.txt`, the
website's imprint), and the mark looked like Git's own rather than like an app for documents. The product owner
compared over fifty proposals on the "GitEdit.md Logo" canvas and chose proposal 18, "Page tile".

## Decision

- The mark is a rounded page with a folded top-right corner and ".md" (Geist 700) on it: one path in a 24 × 24
  viewBox, the page in the ink colour and ".md" cut out of it, so the text shows whatever is behind the mark. The
  glyphs are outlines, so the mark needs no font (favicons, app icons, the installer).
- One source for the path: `MARK_PATH` in `@gitedit/ui` (`Mark`, `Logo`, `AppIcon`) and the same string in
  `apps/desktop/build/icons.mjs`, which generates the app icons and the favicon; the website copies the favicon and
  the 256 px icon and inlines the path in its headers and footers.
- The lockup is the mark and "GitEdit.md" at 2/3 of the mark's size, Geist 700, letter-spacing -0.045em
  (`--ge-tracking-logo`). The app icon keeps the tile geometry (mark at 62.5 % of the tile, radius ≈ 23 %): a white
  mark on black, inverted for GitEdit.md Beta (D-41).
- The mark is our own, so the Git logo credit is gone from Help / About, `ATTRIBUTION.txt` and the imprint.

## Consequences

- One fewer licence to honour; "Git" stays a trademark the imprint names.
- Changing the mark means changing both copies of `MARK_PATH` (tests compare the website's headers with the favicon)
  and running `node apps/desktop/build/icons.mjs`.
- Below 16 px the ".md" fills in; the page shape still reads.
