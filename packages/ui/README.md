# @gitedit/ui

The GitEdit.md design system and component kit: tokens (light and dark), bundled fonts, icons, the logo and
accessible components built on react-aria-components. `#/gallery` in the app (dev:web) shows every component in
every variant and state, light and dark side by side.

## Product rules (apply to every component)

- **Black and white, very clean.** Colour only for diffs, git status, warnings, errors and syntax highlighting in code blocks (tokens `--ge-diff-*`,
  `--ge-status-*`, `--ge-change-dot`, `--ge-warning*`, `--ge-danger*`, `--ge-success*`, merge `--ge-mine*` /
  `--ge-theirs*`, git graph lanes `--ge-graph-1..5*`, code `--ge-syntax-*` (D-39)). Everything else uses `--ge-ink`, `--ge-paper`, `--ge-text-*`, `--ge-surface-*`, `--ge-border-*`.
- **No navigation rail.** Entry points are contextual: status bar, page header, tree context menu, page menu.
- **Icon buttons and ghost/link buttons have hover hints phrased "Press to ..."**. `PressHint` is
  `` `Press to ${string}` ``; `IconButton.hint` is required, and the `Button` types require `hint` for the `ghost`
  and `link` variants. Hints show in the house `Tooltip` on hover (500 ms) and on keyboard focus.
- Light and dark follow the OS (FR-UX-03). Every colour token is a `light-dark()` pair, so `data-theme="light|dark"`
  forces a theme on `<html>` (settings) **or on any subtree** (gallery, previews).
- Fonts: Geist and Geist Mono, bundled via `@fontsource-variable/*` (no network fonts).
- Visual source of truth: the design boards and `design-specs/*.md` (§2 layout, §3 components, §7 icons). Icon paths
  are copied verbatim from the specs.

## Entry points

| Entry | What it holds |
| --- | --- |
| `.` | all components (below), `ICONS`, `ICON_NAMES`, `Icon`, `Mark`, `Logo`, `AppIcon`, `cx`, `MINUS` |
| `./tokens.css` | every `--ge-*` custom property: colours, type scale (`--ge-fs-125` = 12.5px), weights, line heights, spacing (`--ge-space-12`), radii (`--ge-radius-7`), shadows, scrim, focus, z-index, motion, layout |
| `./fonts.css` | Geist / Geist Mono `@font-face` (bundled) |
| `./ui.css` | component styles (`.ge-*`; states via react-aria `data-*` attributes, `.is-*` classes force a state for previews) |

## Components

| Module | Components | Boards |
| --- | --- | --- |
| `icons.tsx` | `Icon` (89 glyphs, `ICON_NAMES`, each drawn in the gallery's Icons section; among them the Checks and Settings glyphs `x-circle`, `check-circle`, `list-checks`, `wand`, `files`, `settings`, `log-out`, the AI glyphs `chat`, `plug`, `activity`, `text-cursor`, `select-dashed`, `diagram`, `stop`, `text-shorter`, `check-circle-thin`, `pen-line`, `printer` (Print…, FR-MD-13), `flask` (the web app's demo banner), and the AI provider marks `brand-anthropic` (simple-icons, CC0), `brand-copilot` (Primer Octicons in simple-icons' version, MIT; notice in `apps/desktop/build/ATTRIBUTION.txt`) and `terminal` (Codex, D-42); plus spec aliases such as `file`, `dots-horizontal`, `refresh-cw`, `warning-triangle`, `close`), `Mark`, `Logo`, `AppIcon` | all, Logos, Problems, Settings |
| `tooltip.tsx` | `Tooltip` (one-line and rich), `TooltipBubble` (static), `withHint`, `PressHint` | Merge RichTooltip, every hint |
| `primitives.tsx` | `Button` (primary, secondary, quiet, ghost, link, danger, on-dark, on-dark-solid; heights 24-48), `LinkButton`, `TextLink`, `IconButton` (ghost, bordered, outlined, toggle, inverse, on-dark; 20/24/28/32), `ToggleButton`, `Kbd` (light, inButton, onDark, field, row), `KeyHint`, `KeyHintBar`, `SegmentedControl` (md, sm, xs, icon), `VisuallyHidden` | all |
| `badges.tsx` | `StatusLetter` / `GitStatusBadge` (M A D R U C), `Chip` (mono, label, small, tones), `StatusChip`, `Badge` (Suggested, HEAD), `PropertyPill`, `ModePill`, `StatusDot`, `ChangeDot`, `DiffStat`, `IconTile`, `RadioDot`, `Swatch`, `HighlightedText` | PageTree, Changes, Compare, Merge, Setup, CommitPicker, Main, Source |
| `menu.tsx` | `Menu` (header 34 / context 32 density, inline mode), `MenuItem` (icon, shortcut, meta, description, destructive, leading tile, submenu chevron), `MenuSection` (heading; single / multiple selection with a trailing check), `MenuSeparator`, `MenuTrigger`, `SubmenuTrigger`, `ContextMenu`, `Popover` | PageMenu, Folder, Branch, Edit slash menu |
| `dialog.tsx` | `Modal`, `DialogTrigger`, `DialogHeader`, `DialogBody`, `DialogFooter`, `DialogFrame` (static), `ConfirmDialog` | BranchPicker, CommitPicker, MergeStart, QuickOpen |
| `fields.tsx` | `TextField`, `TextArea`, `SearchField` (filter, compact, large, palette + shortcut), `Checkbox` (ink, mine, theirs), `RadioGroup`, `Radio` (with description), `Select` (ghost, picker, field) | Changes, Merge, Setup, PageTree, Welcome, pickers, Folder, Edit |
| `switch.tsx` | `Switch` (on/off, 40 × 24 track and 18 knob; `role="switch"`, Space toggles, optional visible label) | Settings |
| `split-button.tsx` | `SplitButton` (a main action joined to a menu button that names what it applies to, "Run checks \| All pages ▾"; two real buttons in a `role="group"`, each with a "Press to …" hint) | Problems |
| `listbox.tsx` | `ListBox`, `Option` / `ListBoxItem` (result 52, branch 44, compact 38, commit 58, menu 32), `ListBoxSection`, `Autocomplete`, `useFilter` | QuickOpen, BranchPicker, CommitPicker |
| `feedback.tsx` | `ProgressBar`, `Spinner`, `Banner` (warning, inverse, danger, neutral), `Callout`, `MarkdownAlert`, `InfoNote`, `ToastQueue` + `ToastRegion` + `ToastView`, `EmptyState`, `EmptyStateAction`, `DropZone` | Source, History, MergeStart, Merge, Main, Welcome, WebEditorDemo |
| `layout.tsx` | `Divider`, `Breadcrumbs` | page headers, status bar, toolbars |
| `tree.tsx` | `TreeRow` (tree 30 / compact 32; kinds, chevron, status, change dot, draft, warning, checks problems (red count pill, amber or grey dot), add button, row actions, context-target ring, dimmed, guides), `FileRow` (title or file-name label) | PageTree, Compare, Changes, Merge |

Decisions where the boards were silent or disagreed:
- Focus: 2px ink outline with 2px offset on controls; fields switch the border to ink plus a 0.5px ring; menu and
  list rows add an inset 1.5px ring for keyboard focus on top of the `#EFEFEF` highlight.
- Destructive menu items are red `#CF222E` on both menus (PageMenu used red, the Folder board black).
- Hover for rows (not designed): `#F2F2F2` (the PageTree value). Disabled menu items `#A6A6A6`.
- GitHub alerts: only Warning is designed (`#9A6700`); Caution uses the error red, Note/Tip/Important stay ink.
- Switch: the board's off track (`#C2C2C2`) is light only; in dark the off track is `--ge-text-dim`, 3.7:1 against
  the page.
- Toasts, ConfirmDialog, Spinner, the danger banner and `C` (copied) are not on a board and are built from the
  existing styles. A toast has up to two actions (`action`, then `secondaryAction`, for a guide that offers two ways). The `danger` button uses `--ge-danger-solid` so white text stays at least 4.5:1 in dark.
- Class names `ge-menu`, `ge-dialog`, `ge-scrim`, `ge-banner`, `ge-badge`, `ge-callout`, `ge-progress`,
  `ge-dropzone`, `ge-mode-pill` are used by the app's placeholder CSS, so the kit uses `ge-menu-list`,
  `ge-dialog-panel`, `ge-modal-scrim`, `ge-banner-bar`, `ge-solid-badge`, `ge-callout-box`, `ge-progress-bar`,
  `ge-drop-zone`, `ge-mode-chip`.

## Layering

- DOM + React package. May import `react`, `react-dom`, `react-aria-components`, `@tanstack/react-virtual`.
- Must not import `@gitedit/app`, `electron`, `node:*` or the platform implementations (oxlint enforced), and by
  convention no domain package either. Components take plain props. Tree semantics (role, keyboard) belong to the
  tree container; `TreeRow` spreads extra attributes onto the row.

## Requirements

FR-UX-03 (light/dark following the OS), NFR-11 (WCAG 2.2 AA, keyboard, screen-reader labels), FR-TREE-10 (status
letters and colours), FR-TREE-14/15 (draft and warning badges on tree rows), FR-CHECK-20 (problem badges on tree rows),
FR-CHECK-05 (the panel's split button), FR-EDIT-18 (keyboard).

## Tests

- Unit (Vitest + Testing Library, happy-dom): `pnpm --filter @gitedit/ui test` (`test/*.test.tsx`: roles, labels,
  keyboard, hints, menus, dialogs, fields, lists, toasts, tree rows).
- Visual smoke (Playwright, Chromium, against dev:web): `pnpm --filter @gitedit/ui e2e` runs `e2e/gallery.spec.ts`
  through the Playwright install of `apps/e2e` (renders every section in both themes without console errors,
  checks board values via computed styles, pointer/keyboard flows for hints, menus, submenus, modals and pickers,
  and writes section screenshots to `e2e/screenshots/`). Keyboard focus inside popovers needs layout, so it is
  covered there rather than in happy-dom.

## TODO

- [x] Tokens, fonts, icons, logo, base primitives
- [x] Component inventory with gallery entries and tests
- [x] Contrast check of the token pairs (light and dark). One design-level gap: `M` `#9A6700` on the selected row
      `#EBEBEB` is 4.08:1 (board colours)
- [x] Content width / font size preferences (FR-UX-03): applied by the app from Settings (`--ge-content-width`,
      `--ge-content-zoom`; `packages/app/src/shell/Appearance.tsx`), page text only
- [ ] Pixel baselines for the gallery screenshots per OS in CI
