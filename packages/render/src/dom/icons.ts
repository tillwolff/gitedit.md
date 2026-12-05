/**
 * Toolbar icons from the Main board (design-specs/Main.md §7): 24 × 24 view box, stroke `currentColor`, drawn at
 * 15 px. Built with `createElementNS` (no HTML parsing, no Trusted Types sink).
 */
const SVG_NS = 'http://www.w3.org/2000/svg';

type Shape = readonly [tag: 'path' | 'rect' | 'circle', attrs: Readonly<Record<string, string>>];

export const ICONS = {
  'zoom-out': { stroke: '2', join: false, shapes: [['path', { d: 'M5 12h14' }]] },
  'zoom-in': {
    stroke: '2',
    join: false,
    shapes: [
      ['path', { d: 'M12 5v14' }],
      ['path', { d: 'M5 12h14' }],
    ],
  },
  fit: {
    stroke: '1.9',
    join: true,
    shapes: [
      ['path', { d: 'M3 8V5a2 2 0 0 1 2-2h3' }],
      ['path', { d: 'M16 3h3a2 2 0 0 1 2 2v3' }],
      ['path', { d: 'M21 16v3a2 2 0 0 1-2 2h-3' }],
      ['path', { d: 'M8 21H5a2 2 0 0 1-2-2v-3' }],
    ],
  },
  maximize: {
    stroke: '1.9',
    join: true,
    shapes: [
      ['path', { d: 'M15 3h6v6' }],
      ['path', { d: 'M9 21H3v-6' }],
      ['path', { d: 'm21 3-7 7' }],
      ['path', { d: 'm3 21 7-7' }],
    ],
  },
  close: {
    stroke: '1.9',
    join: true,
    shapes: [
      ['path', { d: 'M18 6 6 18' }],
      ['path', { d: 'm6 6 12 12' }],
    ],
  },
  reset: {
    stroke: '1.9',
    join: true,
    shapes: [
      ['path', { d: 'M3 12a9 9 0 1 0 2.6-6.4L3 8' }],
      ['path', { d: 'M3 3v5h5' }],
    ],
  },
  check: { stroke: '2.2', join: true, shapes: [['path', { d: 'M20 6 9 17l-5-5' }]] },
  /** The editor's "image" glyph (Edit.md §7), on the placeholder of an image from another website. */
  image: {
    stroke: '2',
    join: true,
    shapes: [
      ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.5' }],
      ['circle', { cx: '9', cy: '10', r: '1.75' }],
      ['path', { d: 'm21 16-4.5-4.5L7 20' }],
    ],
  },
  copy: {
    stroke: '1.8',
    join: true,
    shapes: [
      ['rect', { x: '9', y: '9', width: '12', height: '12', rx: '2' }],
      ['path', { d: 'M5 15V5a2 2 0 0 1 2-2h10' }],
    ],
  },
} as const satisfies Record<string, { stroke: string; join: boolean; shapes: readonly Shape[] }>;

export type IconName = keyof typeof ICONS;

export function icon(doc: Document, name: IconName, size = 15): SVGSVGElement {
  const spec = ICONS[name];
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', spec.stroke);
  svg.setAttribute('stroke-linecap', 'round');
  if (spec.join) svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const [tag, attrs] of spec.shapes as readonly Shape[]) {
    const child = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
    svg.append(child);
  }
  return svg;
}
