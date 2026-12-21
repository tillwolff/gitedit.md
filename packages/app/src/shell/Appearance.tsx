import { useEffect } from 'react';
import { useObservable, useServices } from '../services/context';
import { clampContentWidth } from '../services/contentWidth';

/**
 * The page text's zoom for the Settings "Text size" (`fontScale`: 90/100/110/125), clamped to 0.75–1.5. Page text only
 * ("Menus and panels keep their size").
 */
export function contentZoom(fontScale: number): number {
  if (!Number.isFinite(fontScale) || fontScale <= 0) return 1;
  return Math.min(1.5, Math.max(0.75, fontScale / 100));
}

/** The design width of the left panel is the smallest it gets. */
export const TREE_WIDTH_MIN = 280;
export const TREE_WIDTH_MAX = 640;

export function clampTreeWidth(px: number): number {
  if (!Number.isFinite(px)) return TREE_WIDTH_MIN;
  return Math.round(Math.min(TREE_WIDTH_MAX, Math.max(TREE_WIDTH_MIN, px)));
}

/** The chat's design width (AiChat board), what a double-click on its divider goes back to. */
export const CHAT_WIDTH_DEFAULT = 380;
export const CHAT_WIDTH_MIN = 320;
export const CHAT_WIDTH_MAX = 800;

export function clampChatWidth(px: number): number {
  if (!Number.isFinite(px)) return CHAT_WIDTH_DEFAULT;
  return Math.round(Math.min(CHAT_WIDTH_MAX, Math.max(CHAT_WIDTH_MIN, px)));
}

/**
 * Applies the appearance settings to `<html>` (FR-UX-03, #180); mounted once by `App`.
 * - Theme: `system` leaves out `data-theme`, so `color-scheme: light dark` and the `light-dark()` tokens follow the OS
 *   live; `light` / `dark` force one theme.
 * - `--ge-content-width`: the page column's width (`contentWidth`, clamped by `clampContentWidth`); dragging the
 *   column's edges (`ContentWidthResizers`) sets it while the drag lasts.
 * - `--ge-content-zoom` ({@link contentZoom}): Read's article and the Source split preview apply it as CSS `zoom`;
 *   Edit and Source scale the editor's font sizes with it instead (`--ge-ed-text-scale` in `edit.css`), because
 *   ProseMirror and CodeMirror map pointer and caret positions themselves and `zoom` would throw them off.
 * - `--ge-tree-width` and `--ge-chat-width`: the left panel and the chat, as dragged with their dividers, clamped.
 */
export function AppearanceSync() {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const { theme, contentWidth, fontScale, treeWidth, chatWidth } = settings;
  useEffect(() => {
    const el = document.documentElement;
    if (theme === 'system') delete el.dataset['theme'];
    else el.dataset['theme'] = theme;
    el.style.setProperty('--ge-content-width', `${clampContentWidth(contentWidth)}px`);
    el.style.setProperty('--ge-content-zoom', String(contentZoom(fontScale)));
    el.style.setProperty('--ge-tree-width', `${clampTreeWidth(treeWidth)}px`);
    el.style.setProperty('--ge-chat-width', `${clampChatWidth(chatWidth)}px`);
  }, [theme, contentWidth, fontScale, treeWidth, chatWidth]);
  return null;
}
