/**
 * The page width setting (`UserSettings.contentWidth`, #180): the width of the text column in Read and Edit, in CSS px
 * at 100 % text size (the column widens with the text size). Set by dragging the column's edges or in Settings >
 * Appearance (Default | Full width | Custom); applied as `--ge-content-width` by `AppearanceSync` (`shell/Appearance.tsx`).
 * A width other than Default and Full width is Custom; the last one is kept (`contentWidthCustom`) for Custom to go back to.
 */

/** "Default": the design width (Main.md §2.4); what a double-click on the column's edge goes back to. */
export const CONTENT_WIDTH_DEFAULT = 680;
/** "Wide" of earlier versions: what Custom starts with until a width is dragged. */
export const CONTENT_WIDTH_WIDE = 880;
/** The narrowest column: about 50 characters of body text a line. */
export const CONTENT_WIDTH_MIN = 400;
/** "Full width": wider than the column gets on most screens, so it fills the room beside the page tree. */
export const CONTENT_WIDTH_MAX = 2000;

/**
 * A stored page width in this version's shape: a whole number of px within {@link CONTENT_WIDTH_MIN}–
 * {@link CONTENT_WIDTH_MAX}. Earlier versions stored `'normal'` or `'wide'`; anything else is the default.
 */
export function clampContentWidth(value: unknown): number {
  if (value === 'wide') return CONTENT_WIDTH_WIDE;
  if (typeof value !== 'number' || !Number.isFinite(value)) return CONTENT_WIDTH_DEFAULT;
  return Math.round(Math.min(CONTENT_WIDTH_MAX, Math.max(CONTENT_WIDTH_MIN, value)));
}

/** Whether a page width is Custom: neither Default nor Full width. */
export function isCustomContentWidth(px: number): boolean {
  return px !== CONTENT_WIDTH_DEFAULT && px !== CONTENT_WIDTH_MAX;
}

/** The width Custom goes back to: the last custom width (`contentWidthCustom`), or 880 when none was set. */
export function customContentWidth(value: unknown): number {
  const px = clampContentWidth(value === undefined || value === null ? CONTENT_WIDTH_WIDE : value);
  return isCustomContentWidth(px) ? px : CONTENT_WIDTH_WIDE;
}

/**
 * The settings change for a new page width: a Custom one is also kept as the width Custom goes back to (#180), so
 * dragging a page's edge, then Default, then Custom brings the dragged width back.
 */
export function contentWidthPatch(px: number): { contentWidth: number; contentWidthCustom?: number } {
  const width = clampContentWidth(px);
  return isCustomContentWidth(width) ? { contentWidth: width, contentWidthCustom: width } : { contentWidth: width };
}
