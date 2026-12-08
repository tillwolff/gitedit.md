/**
 * Tiny DOM helpers for the editor chrome (no framework, no `innerHTML`: CONTRIBUTING "Security", Trusted Types).
 */

type Child = Node | string | null | undefined | false;

export type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;

/** Creates an HTML element. `on<event>` attributes become listeners; `false`/`null` attributes are skipped. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) setAttrs(el, attrs);
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return el;
}

export function setAttrs(el: Element, attrs: Attrs): void {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.setAttribute('class', String(v));
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Icon bodies from design-specs/Edit.md §7 and Source.md §7 (element name + attributes). */
type IconPart = readonly [string, Readonly<Record<string, string>>];
interface IconDef {
  readonly parts: readonly IconPart[];
  readonly stroke?: number;
  readonly fill?: boolean;
  readonly viewBox?: string;
  readonly join?: boolean;
}

const p = (d: string): IconPart => ['path', { d }];
const c = (cx: number, cy: number, r: number): IconPart => ['circle', { cx: String(cx), cy: String(cy), r: String(r) }];
const rect = (x: number, y: number, w: number, hh: number, rx: number): IconPart => [
  'rect',
  { x: String(x), y: String(y), width: String(w), height: String(hh), rx: String(rx) },
];

export const ICONS = {
  plus: { parts: [p('M12 5v14'), p('M5 12h14')], stroke: 2, join: false },
  grip: { parts: [c(3.5, 3, 1.3), c(8.5, 3, 1.3), c(3.5, 8, 1.3), c(8.5, 8, 1.3), c(3.5, 13, 1.3), c(8.5, 13, 1.3)], fill: true, viewBox: '0 0 12 16' },
  'chevron-down': { parts: [p('m6 9 6 6 6-6')], stroke: 2.2 },
  'chevron-right': { parts: [p('m9 6 6 6-6 6')], stroke: 2.2 },
  'chevron-up': { parts: [p('m18 15-6-6-6 6')], stroke: 2.2 },
  copy: { parts: [rect(9, 9, 12, 12, 2), p('M5 15V5a2 2 0 0 1 2-2h10')], stroke: 1.8 },
  code: { parts: [p('m16 18 6-6-6-6'), p('m8 6-6 6 6 6')], stroke: 2 },
  chat: { parts: [p('M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z')], stroke: 2 },
  link: { parts: [p('M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7'), p('M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7')], stroke: 2 },
  'list-bullets': { parts: [p('M9 6h11'), p('M9 12h11'), p('M9 18h11'), c(4.5, 6, 1), c(4.5, 12, 1), c(4.5, 18, 1)], stroke: 2, join: false },
  'checkbox-checked': { parts: [rect(3, 3, 18, 18, 3), p('m8 12 3 3 5-6')], stroke: 2 },
  quote: { parts: [p('M7 7h4v5c0 3-2 5-4 5'), p('M15 7h4v5c0 3-2 5-4 5')], stroke: 2 },
  minus: { parts: [p('M3 12h18')], stroke: 2, join: false },
  table: { parts: [rect(3, 4, 18, 16, 2), p('M3 10h18'), p('M3 15h18'), p('M10 4v16')], stroke: 2 },
  'alert-triangle': { parts: [p('M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z'), p('M12 9v4'), p('M12 17h.01')], stroke: 2 },
  flow: { parts: [rect(3, 3, 7, 6, 1.5), rect(14, 15, 7, 6, 1.5), p('M6.5 9v7a2 2 0 0 0 2 2H14')], stroke: 2 },
  sigma: { parts: [p('M18 5H6l6 7-6 7h12')], stroke: 2 },
  image: { parts: [rect(3, 4, 18, 16, 2.5), c(9, 10, 1.75), p('m21 16-4.5-4.5L7 20')], stroke: 2 },
  shapes: { parts: [rect(3, 3, 8, 8, 1.5), c(17, 7, 4), p('M7 14l4 7H3z'), rect(14, 14, 7, 7, 1.5)], stroke: 2 },
  close: { parts: [p('M18 6 6 18'), p('m6 6 12 12')], stroke: 2.2, join: false },
  trash: { parts: [p('M4 7h16'), p('M10 11v6'), p('M14 11v6'), p('M6 7l1 13h10l1-13'), p('M9 7V4h6v3')], stroke: 1.8 },
  'arrow-up': { parts: [p('M12 19V5'), p('m5 12 7-7 7 7')], stroke: 2 },
  'arrow-down': { parts: [p('M12 5v14'), p('m19 12-7 7-7-7')], stroke: 2 },
  'arrow-left': { parts: [p('M19 12H5'), p('m12 19-7-7 7-7')], stroke: 2 },
  'arrow-right': { parts: [p('M5 12h14'), p('m12 5 7 7-7 7')], stroke: 2 },
  'align-left': { parts: [p('M4 6h16'), p('M4 12h10'), p('M4 18h13')], stroke: 2, join: false },
  'align-center': { parts: [p('M4 6h16'), p('M7 12h10'), p('M5.5 18h13')], stroke: 2, join: false },
  'align-right': { parts: [p('M4 6h16'), p('M10 12h10'), p('M7 18h13')], stroke: 2, join: false },
  'row-add': { parts: [rect(3, 4, 18, 8, 2), p('M12 15v6'), p('M9 18h6')], stroke: 1.8 },
  'column-add': { parts: [rect(4, 3, 8, 18, 2), p('M15 12h6'), p('M18 9v6')], stroke: 1.8 },
  format: { parts: [p('M4 6h16'), p('M4 10h16'), p('M4 14h16'), p('M4 18h16')], stroke: 1.8, join: false },
  'circle-x': { parts: [c(12, 12, 9), p('m15 9-6 6'), p('m9 9 6 6')], stroke: 2.2 },
  'circle-info': { parts: [c(12, 12, 9), p('M12 11v5'), p('M12 8h.01')], stroke: 2.2 },
  download: { parts: [p('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'), p('m7 10 5 5 5-5'), p('M12 15V3')], stroke: 2 },
} as const satisfies Record<string, IconDef>;

export type IconName = keyof typeof ICONS;

/** An inline SVG icon (`aria-hidden`). */
export function icon(name: IconName, size = 15, strokeOverride?: number): SVGSVGElement {
  const def: IconDef = ICONS[name];
  const svg = document.createElementNS(SVG_NS, 'svg');
  const vb = def.viewBox ?? '0 0 24 24';
  svg.setAttribute('viewBox', vb);
  if (def.viewBox) {
    const [, , w, hh] = vb.split(' ').map(Number);
    svg.setAttribute('width', String((size * w!) / hh!));
  } else svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (def.fill) svg.setAttribute('fill', 'currentColor');
  else {
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(strokeOverride ?? def.stroke ?? 2));
    svg.setAttribute('stroke-linecap', 'round');
    if (def.join !== false) svg.setAttribute('stroke-linejoin', 'round');
  }
  for (const [tag, a] of def.parts) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(a)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}

/** A `<kbd>` hint (design: "Ctrl S" format, "Cmd" on macOS). */
export function kbd(text: string): HTMLElement {
  return h('kbd', { class: 'ge-ed-kbd' }, text);
}

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

/** "Ctrl" / "Cmd". */
export const MOD_LABEL = IS_MAC ? 'Cmd' : 'Ctrl';

/** Clamps `v` into `[lo, hi]`. */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Inserts HTML produced by a trusted renderer (KaTeX, sanitized Mermaid SVG) through the host's policy. */
export function setTrustedHtml(el: Element, html: string, policy: ((html: string) => unknown) | undefined): void {
  const value = policy ? policy(html) : html;
  // The value comes from the host's Trusted Types policy (`gitedit-html`) when one is given (production CSP).
  (el as unknown as { innerHTML: unknown }).innerHTML = value;
}

/** Puts a rendered preview (node or trusted HTML) into `el`. */
export function putPreview(el: Element, content: string | Node, policy: ((html: string) => unknown) | undefined): void {
  el.replaceChildren();
  if (typeof content === 'string') setTrustedHtml(el, content, policy);
  else el.append(content);
}
