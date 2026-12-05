/**
 * @gitedit/ui — the GitEdit.md design system and component kit (FR-UX-03, NFR-11, FR-TREE-10).
 *
 * - Tokens: `@gitedit/ui/tokens.css` (`--ge-*`, light + dark via `light-dark()`, `data-theme` forces a theme on any
 *   subtree), fonts `@gitedit/ui/fonts.css` (bundled Geist), styles `@gitedit/ui/ui.css`.
 * - Components are built on react-aria-components (keyboard, focus, screen readers; WCAG 2.2 AA) and take plain props.
 * - Product rules: black and white; colour only for diffs, git status, warnings and errors; no navigation rail; icon
 *   and ghost buttons carry "Press to …" hints (typed as {@link PressHint}, shown in the house {@link Tooltip}).
 *
 * Visual source of truth: the GitEdit MVP boards and design-specs/*.md. `#/gallery` in the app shows every
 * component in every state, light and dark.
 */
export * from './icons';
export * from './tooltip';
export * from './primitives';
export * from './badges';
export * from './menu';
export * from './split-button';
export * from './dialog';
export * from './fields';
export * from './switch';
export * from './listbox';
export * from './feedback';
export * from './layout';
export * from './tree';
export { cx, MINUS } from './util';
