import { useEffect } from 'react';
import { useObservable, useServices } from '../services/context';
import { clampContentWidth } from '../services/contentWidth';

/**
 * Appearance hooks (FR-UX-03): light and dark follow the OS, adjustable content width and font size.
 *
 * - Theme: `settings.theme === 'system'` leaves `<html>` without `data-theme`, so `color-scheme: light dark` and the
 *   `light-dark()` tokens follow the OS live; `light`/`dark` force one theme through `data-theme`.
 * - Content width and font size become CSS custom properties on `<html>`, read by the page column
 *   (`screens/page/read/read.css`) and by anything else that renders page content:
 *   - `--ge-content-width`: the `contentWidth` setting in px (#180; default 680, Main.md §2.4), clamped by
 *     `clampContentWidth` (`services/contentWidth.ts`). Dragging the column's edges (`ContentWidthResizers`) sets it
 *     while the drag lasts and stores it when the drag ends;
 *   - `--ge-content-zoom`: `fontScale / 100` (Settings "Text size": 90/100/110/125), clamped to 0.75–1.5. Page text
 *     only ("Menus and panels keep their size"): Read's article and the Source split preview apply it as CSS `zoom`
 *     (every board size scales together); Edit and Source pass it to the editor as `--ge-ed-text-scale`
 *     (`screens/page/edit/edit.css`), which scales font sizes instead, because ProseMirror and CodeMirror map pointer
 *     and caret positions themselves and `zoom` would throw them off. The Edit column widens with it like Read's.
 * - The left panel width (`treeWidth`, dragged with the divider in `AppShell`) becomes `--ge-tree-width`, clamped to
 *   {@link TREE_WIDTH_MIN}–{@link TREE_WIDTH_MAX}; the chat's width (`chatWidth`, dragged with the divider on its left
 *   edge in `ChatPanel`) becomes `--ge-chat-width`, clamped to {@link CHAT_WIDTH_MIN}–{@link CHAT_WIDTH_MAX}.
 *
 * Mounted once by `App`.
 */
export function contentZoom(fontScale: number): number {
  if (!Number.isFinite(fontScale) || fontScale <= 0) return 1;
  return Math.min(1.5, Math.max(0.75, fontScale / 100));
}

/** The design width of the left panel (Main.md §2.1) is the smallest it gets. */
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

/** The effective theme (`light` | `dark`) after following the OS (for code that cannot use CSS, e.g. Mermaid). */
export function useEffectiveTheme(): 'light' | 'dark' {
  const services = useServices();
  return useObservable(services.app.theme);
}
