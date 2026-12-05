import type { AlertType } from '@gitedit/markdown';
import type { Element, ElementContent, Root as HastRoot } from 'hast';

/**
 * GitHub alerts (FR-MD-02): a top-level blockquote whose first line is `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`,
 * `[!WARNING]` or `[!CAUTION]` (case-insensitive) becomes
 * `<div class="markdown-alert markdown-alert-warning ge-alert ge-alert--warning" role="note">` with a title row.
 * Colours follow the board and the colour rule (Main.md §4, proposed): NOTE/TIP/IMPORTANT ink, WARNING `#9A6700`,
 * CAUTION `#CF222E` (styles.css). Icons are 16 px stroke icons in the style of the board's warning triangle.
 */
export const ALERT_TITLES: Readonly<Record<AlertType, string>> = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };

const ICON_PATHS: Readonly<Record<AlertType, string>> = {
  NOTE: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  TIP: '<path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2V17h5v-1.2c.1-.8.5-1.5 1.1-2A6 6 0 0 0 12 3z"/>',
  IMPORTANT: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v4"/><path d="M12 14h.01"/>',
  WARNING: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  CAUTION: '<path d="M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
};

export function alertIconSvg(type: AlertType): string {
  return `<svg class="ge-alert__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[type]}</svg>`;
}

const MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;

function isBlank(node: ElementContent): boolean {
  return node.type === 'text' && node.value.trim() === '';
}

/** Rewrites the top-level blockquote of an alert block in place. Returns `false` when the marker is not found. */
export function transformAlert(tree: HastRoot, type: AlertType): boolean {
  const index = tree.children.findIndex((c) => c.type === 'element' && c.tagName === 'blockquote');
  if (index < 0) return false;
  const quote = tree.children[index] as Element;
  const first = quote.children.find((c): c is Element => c.type === 'element');
  if (!first || first.tagName !== 'p') return false;
  const head = first.children[0];
  if (!head || head.type !== 'text' || !MARKER.test(head.value)) return false;
  head.value = head.value.replace(MARKER, '');
  if (head.value === '') {
    first.children.shift();
    // `[!NOTE]` followed by a hard break (`[!NOTE]\` or two trailing spaces).
    const next = first.children[0];
    if (next && next.type === 'element' && next.tagName === 'br') first.children.shift();
    if (first.children[0]?.type === 'text') (first.children[0] as { value: string }).value = (first.children[0] as { value: string }).value.replace(/^\n/, '');
  }
  const body = first.children.every(isBlank) ? quote.children.filter((c) => c !== first) : quote.children;
  const lower = type.toLowerCase();
  const title: Element = {
    type: 'element',
    tagName: 'p',
    properties: { className: ['markdown-alert-title', 'ge-alert__title'] },
    children: [{ type: 'raw', value: alertIconSvg(type) } as unknown as ElementContent, { type: 'text', value: ALERT_TITLES[type] }],
  };
  const alert: Element = {
    type: 'element',
    tagName: 'div',
    properties: { className: ['markdown-alert', `markdown-alert-${lower}`, 'ge-alert', `ge-alert--${lower}`], role: 'note', dir: 'auto' },
    children: [title, ...body],
  };
  if (quote.position) alert.position = quote.position;
  tree.children[index] = alert;
  return true;
}
