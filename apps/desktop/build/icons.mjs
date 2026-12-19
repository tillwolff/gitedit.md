#!/usr/bin/env node
/**
 * Generates the GitEdit.md app icons from the Logo board geometry (logo proposal 18 "Page tile", D-44), with Node only
 * (no image libraries): the mark path is flattened, filled with an anti-aliased non-zero scanline rasterizer and encoded
 * as PNG, ICO and ICNS.
 *
 *   node apps/desktop/build/icons.mjs        # writes next to this file
 *
 * Outputs (electron-builder `buildResources: build`):
 * - icon.svg              the source of truth. GitEdit.md: the bare page in black on transparent, with ".md" and the fold
 *                         line in white (D-51); the page fills the icon edge to edge (`PAGE_BOX`), as other apps' icons
 *                         fill their taskbar tile
 * - icon.png              1024 × 1024 (also the fallback electron-builder converts from)
 * - icons/<N>x<N>.png     16 … 1024 (Linux icon set; 1024, 512 and 256 are the sizes the desktop build needs)
 * - icon.ico              Windows: 16, 24, 32, 48, 64, 128 (BMP) and 256 (PNG)
 * - icon.icns             macOS: the page on Apple's icon grid (824 of 1024, centred) at 16 … 1024
 * - favicon.svg           the bare mark (favicon rule: below 32 px no tile), ink on light, white on dark; ".md" is cut
 *                         out, so it shows the page behind
 * - dark/                 icon.svg, icon.png and icon.ico of GitEdit.md's page inverted (white page, black ".md" and fold):
 *                         the window and shortcut icon while Windows' taskbar is dark (D-51, src/main/window-icon.ts,
 *                         installer.nsh); Windows does not switch an unpackaged app's icons with the theme itself
 * - appx/                 the Microsoft Store package's logos and small icons at several scales and target sizes (D-53,
 *                         `storeAssets()`), the small icons also as light and dark taskbar versions
 * - beta/                 the same icons (favicon aside) for GitEdit.md Beta (D-41, D-51): an orange banner with "BETA"
 *                         across the bottom of the page, so the two installed apps tell apart (scripts/release-channels.mjs
 *                         points here); beta/dark/ is its window icon on a dark taskbar, like dark/
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const OUT = dirname(fileURLToPath(import.meta.url));

/**
 * The GitEdit.md mark (24 × 24 viewBox), identical to `MARK_PATH` in @gitedit/ui: a rounded page with a folded corner
 * and ".md" (Geist 700, as outlines) cut out of it. On the tile the cut-out shows the tile's colour.
 */
export const MARK_PATH =
  'M7 1.5L15.5 1.5L15.5 6C15.5 7.105 16.395 8 17.5 8L22.5 8L22.5 17C22.5 20.038 20.038 22.5 17 22.5L7 22.5C3.962 22.5 1.5 20.038 1.5 17L1.5 7C1.5 3.962 3.962 1.5 7 1.5ZM15.918 17.508Q16.422 17.508 16.814 17.293Q17.205 17.078 17.403 16.691L17.43 17.4L18.725 17.4L18.725 11.01L17.375 11.01L17.375 13.264Q17.182 12.889 16.808 12.679Q16.433 12.468 15.918 12.468Q15.319 12.468 14.873 12.777Q14.426 13.085 14.183 13.652Q13.94 14.218 13.94 14.988Q13.94 15.758 14.181 16.325Q14.421 16.891 14.865 17.199Q15.308 17.508 15.918 17.508ZM6.599 17.4L7.949 17.4L7.949 14.693Q7.949 14.329 8.043 14.069Q8.137 13.809 8.308 13.674Q8.48 13.539 8.727 13.539Q9.123 13.539 9.283 13.834Q9.443 14.129 9.443 14.693L9.443 17.4L10.664 17.4L10.664 14.693Q10.664 14.326 10.756 14.067Q10.847 13.809 11.019 13.674Q11.191 13.539 11.438 13.539Q11.819 13.539 11.993 13.822Q12.167 14.104 12.167 14.671L12.167 17.4L13.517 17.4L13.517 14.299Q13.517 13.701 13.318 13.293Q13.119 12.886 12.757 12.677Q12.395 12.468 11.899 12.468Q11.53 12.468 11.232 12.618Q10.934 12.769 10.732 13.058Q10.612 13.23 10.534 13.45Q10.405 13.07 10.136 12.818Q9.764 12.468 9.159 12.468Q8.815 12.468 8.526 12.612Q8.237 12.756 8.035 13.026Q7.923 13.175 7.845 13.359L7.816 12.576L6.599 12.576ZM17 1.5L22.5 7L17 7ZM16.363 16.469Q15.895 16.469 15.613 16.065Q15.332 15.661 15.332 14.988Q15.332 14.3 15.611 13.903Q15.89 13.507 16.363 13.507Q16.689 13.507 16.914 13.672Q17.139 13.838 17.257 14.166Q17.375 14.495 17.375 14.988Q17.375 15.474 17.257 15.804Q17.139 16.135 16.914 16.302Q16.689 16.469 16.363 16.469ZM4.716 17.4L6.181 17.4L6.181 16.021L4.716 16.021Z';

/**
 * What fills the mark's cut-outs on the bare page icon: the fold line between the page and its folded corner, and a box
 * behind ".md". Both reach a little into the page, which is painted over them, so no seam shows; the fold line ends at
 * the page's top and right edges.
 */
export const CUT_FILL_PATH = 'M15.4 1.5L17.1 1.5L17.1 6.9L22.5 6.9L22.5 8.1L15.4 8.1ZM4.6 10.9L18.9 10.9L18.9 17.6L4.6 17.6Z';

/** The page's outline: the first contour of MARK_PATH (the banner is cut to it). */
const PAGE_OUTLINE_PATH = MARK_PATH.slice(0, MARK_PATH.indexOf('Z') + 1);

/** Where GitEdit.md Beta's banner starts (24-unit box): below ".md", down to the page's bottom edge. */
export const BANNER_TOP = 18.2;

/** "BETA" (Geist 700, 3.5 units, tracked 0.25, as outlines) centred on the banner, so no font is needed. */
export const BETA_TEXT_PATH =
  'M7.24 21.55V19.065H8.207Q8.669 19.065 8.914 19.227Q9.158 19.389 9.158 19.74Q9.158 19.895 9.096 20.009Q9.033 20.123 8.912 20.189Q8.791 20.255 8.618 20.268L8.617 20.263Q8.931 20.282 9.097 20.442Q9.263 20.601 9.263 20.865Q9.263 21.211 9.02 21.381Q8.776 21.55 8.326 21.55ZM7.771 21.117H8.299Q8.491 21.117 8.608 21.039Q8.726 20.96 8.726 20.802Q8.726 20.644 8.609 20.562Q8.493 20.48 8.299 20.48H7.771ZM7.771 20.093H8.19Q8.388 20.093 8.504 20.017Q8.621 19.941 8.621 19.796Q8.621 19.642 8.507 19.57Q8.394 19.498 8.19 19.498H7.771ZM9.95 21.55V19.065H11.679V19.512H10.482V20.083H11.637V20.525H10.482V21.103H11.707V21.55ZM12.9 21.55V19.512H12.156V19.065H14.178V19.512H13.434V21.55ZM14.53 21.55 15.426 19.065H16.057L16.953 21.55H16.401L16.218 21.021H15.263L15.08 21.55ZM15.413 20.585H16.07L15.743 19.624Z';

/**
 * Each app icon (D-41, D-51): GitEdit.md is the bare page (`page` on transparent, `cut` in ".md" and the fold line),
 * `dark` the same inverted for a dark taskbar; GitEdit.md Beta adds an orange banner with "BETA" across the bottom of
 * the page (`betaDark` on the inverted page). The orange is the icon's own: the app's UI stays black and white (D-39).
 */
export const ICON_STYLES = {
  production: { title: 'GitEdit.md', page: '#0A0A0A', cut: '#FFFFFF' },
  dark: { title: 'GitEdit.md', page: '#FFFFFF', cut: '#0A0A0A' },
  beta: { title: 'GitEdit.md Beta', page: '#0A0A0A', cut: '#FFFFFF', banner: '#E8590C', bannerText: '#FFFFFF' },
  betaDark: { title: 'GitEdit.md Beta', page: '#FFFFFF', cut: '#0A0A0A', banner: '#E8590C', bannerText: '#FFFFFF' },
};

/**
 * The page's square in the mark's 24-unit box (its outline runs from 1.5 to 22.5 on both axes). The app icons draw this
 * square, not the 24-unit box, at the size they are given, so the page fills them edge to edge like other apps' icons on
 * the Windows taskbar; in the 24-unit box it covered only 87.5 % of the icon and looked smaller than its neighbours.
 */
export const PAGE_BOX = { x: 1.5, y: 1.5, size: 21 };

const rgb = (hex) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));

// ------------------------------------------------------------------------------------------------- geometry

/** Parses SVG path data (M L H V C S Q T Z, absolute and relative) into polylines in path units. */
export function flattenPath(d, segmentsPerCurve = 24) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  const polys = [];
  let poly = null;
  let i = 0;
  let cmd = '';
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  let lastCtrl = null; // reflected control point for S/T
  const num = () => Number(tokens[i++]);
  const isNum = () => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);
  const lineTo = (nx, ny) => {
    poly.push([nx, ny]);
    x = nx;
    y = ny;
  };
  const cubic = (x1, y1, x2, y2, x3, y3) => {
    const x0 = x;
    const y0 = y;
    for (let k = 1; k <= segmentsPerCurve; k++) {
      const t = k / segmentsPerCurve;
      const u = 1 - t;
      poly.push([
        u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
        u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
      ]);
    }
    x = x3;
    y = y3;
  };
  while (i < tokens.length) {
    if (!isNum()) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': {
        const nx = ox + num();
        const ny = oy + num();
        poly = [[nx, ny]];
        polys.push(poly);
        x = sx = nx;
        y = sy = ny;
        cmd = rel ? 'l' : 'L'; // implicit lineto after moveto
        lastCtrl = null;
        break;
      }
      case 'L':
        lineTo(ox + num(), oy + num());
        lastCtrl = null;
        break;
      case 'H':
        lineTo((rel ? x : 0) + num(), y);
        lastCtrl = null;
        break;
      case 'V':
        lineTo(x, (rel ? y : 0) + num());
        lastCtrl = null;
        break;
      case 'C': {
        const x1 = ox + num();
        const y1 = oy + num();
        const x2 = ox + num();
        const y2 = oy + num();
        const x3 = ox + num();
        const y3 = oy + num();
        cubic(x1, y1, x2, y2, x3, y3);
        lastCtrl = [x2, y2];
        break;
      }
      case 'S': {
        const x1 = lastCtrl ? 2 * x - lastCtrl[0] : x;
        const y1 = lastCtrl ? 2 * y - lastCtrl[1] : y;
        const x2 = ox + num();
        const y2 = oy + num();
        const x3 = ox + num();
        const y3 = oy + num();
        cubic(x1, y1, x2, y2, x3, y3);
        lastCtrl = [x2, y2];
        break;
      }
      case 'Q':
      case 'T': {
        const q1x = cmd.toUpperCase() === 'Q' ? ox + num() : lastCtrl ? 2 * x - lastCtrl[0] : x;
        const q1y = cmd.toUpperCase() === 'Q' ? oy + num() : lastCtrl ? 2 * y - lastCtrl[1] : y;
        const x3 = ox + num();
        const y3 = oy + num();
        cubic(x + (2 / 3) * (q1x - x), y + (2 / 3) * (q1y - y), x3 + (2 / 3) * (q1x - x3), y3 + (2 / 3) * (q1y - y3), x3, y3);
        lastCtrl = [q1x, q1y];
        break;
      }
      case 'Z':
        poly.push([sx, sy]);
        x = sx;
        y = sy;
        lastCtrl = null;
        break;
      default:
        throw new Error(`Unsupported path command ${cmd}`);
    }
  }
  return polys;
}

const transform = (polys, scale, dx, dy) => polys.map((p) => p.map(([px, py]) => [px * scale + dx, py * scale + dy]));

// ------------------------------------------------------------------------------------------------- rasterizer

/** Coverage (0..1 per pixel) of polygons under the non-zero rule: 16 sub-scanlines, exact horizontal coverage. */
export function rasterize(polys, width, height, subsamples = 16) {
  const cover = new Float32Array(width * height);
  const edges = [];
  for (const p of polys)
    for (let k = 0; k + 1 < p.length; k++) {
      const [x0, y0] = p[k];
      const [x1, y1] = p[k + 1];
      if (y0 !== y1) edges.push(y0 < y1 ? [x0, y0, x1, y1, 1] : [x1, y1, x0, y0, -1]);
    }
  const crossings = [];
  for (let py = 0; py < height; py++) {
    for (let s = 0; s < subsamples; s++) {
      const sy = py + (s + 0.5) / subsamples;
      crossings.length = 0;
      for (const [x0, y0, x1, y1, dir] of edges) if (sy >= y0 && sy < y1) crossings.push([x0 + ((sy - y0) * (x1 - x0)) / (y1 - y0), dir]);
      if (crossings.length < 2) continue;
      crossings.sort((a, b) => a[0] - b[0]);
      let winding = 0;
      for (let c = 0; c + 1 < crossings.length; c++) {
        winding += crossings[c][1];
        if (winding === 0) continue;
        const xa = Math.max(0, crossings[c][0]);
        const xb = Math.min(width, crossings[c + 1][0]);
        if (xb <= xa) continue;
        const row = py * width;
        const w = 1 / subsamples;
        const pa = Math.floor(xa);
        const pb = Math.min(width - 1, Math.floor(xb));
        if (pa === pb) {
          cover[row + pa] += (xb - xa) * w;
          continue;
        }
        cover[row + pa] += (pa + 1 - xa) * w;
        for (let px = pa + 1; px < pb; px++) cover[row + px] += w;
        if (pb < width) cover[row + pb] += (xb - pb) * w;
      }
    }
  }
  for (let k = 0; k < cover.length; k++) cover[k] = Math.min(1, cover[k]);
  return cover;
}

/** Straight-alpha RGBA image: transparent, then each layer `{ polys, color }` composited source-over. */
function paint(width, height, layers) {
  const r = new Float32Array(width * height);
  const g = new Float32Array(width * height);
  const b = new Float32Array(width * height);
  const a = new Float32Array(width * height);
  for (const layer of layers) {
    const cov = rasterize(layer.polys, width, height);
    const [cr, cg, cb] = layer.color;
    for (let k = 0; k < cov.length; k++) {
      const s = cov[k];
      if (s === 0) continue;
      r[k] = cr * s + r[k] * (1 - s);
      g[k] = cg * s + g[k] * (1 - s);
      b[k] = cb * s + b[k] * (1 - s);
      a[k] = s + a[k] * (1 - s);
    }
  }
  const out = Buffer.alloc(width * height * 4);
  for (let k = 0; k < a.length; k++) {
    const alpha = a[k];
    out[k * 4] = alpha > 0 ? Math.round(r[k] / alpha) : 0;
    out[k * 4 + 1] = alpha > 0 ? Math.round(g[k] / alpha) : 0;
    out[k * 4 + 2] = alpha > 0 ? Math.round(b[k] / alpha) : 0;
    out[k * 4 + 3] = Math.round(alpha * 255);
  }
  return out;
}

const MARK = flattenPath(MARK_PATH);
const CUT_FILL = flattenPath(CUT_FILL_PATH);
const BETA_TEXT = flattenPath(BETA_TEXT_PATH);

/** The part of a closed polyline at or below `y0` (Sutherland–Hodgman against one horizontal edge). */
export function clipBelow(poly, y0) {
  const out = [];
  for (let k = 0; k + 1 < poly.length; k++) {
    const [ax, ay] = poly[k];
    const [bx, by] = poly[k + 1];
    if (ay >= y0) out.push([ax, ay]);
    if (ay >= y0 !== by >= y0) out.push([ax + ((y0 - ay) * (bx - ax)) / (by - ay), y0]);
  }
  if (out.length) out.push(out[0]);
  return out;
}

const BANNER = [clipBelow(flattenPath(PAGE_OUTLINE_PATH)[0], BANNER_TOP)];

/**
 * The app icon at `canvas` px in `style` (ICON_STYLES), the page ({@link PAGE_BOX}) drawn at `box` px centred on the
 * canvas (`box === canvas`, or 824/1024 of it on Apple's grid): the cut-out fill, the page, then the beta's banner and text.
 */
export function renderAppIcon(canvas, box = canvas, style = ICON_STYLES.production) {
  return renderAppIconOn(canvas, canvas, box, style);
}

/** The app icon on a `width` × `height` px canvas, the page ({@link PAGE_BOX}) drawn at `box` px centred on it. */
export function renderAppIconOn(width, height, box, style = ICON_STYLES.production) {
  const scale = box / PAGE_BOX.size;
  const at = (polys) => transform(polys, scale, (width - box) / 2 - PAGE_BOX.x * scale, (height - box) / 2 - PAGE_BOX.y * scale);
  const layers = [
    { polys: at(CUT_FILL), color: rgb(style.cut) },
    { polys: at(MARK), color: rgb(style.page) },
  ];
  if (style.banner) layers.push({ polys: at(BANNER), color: rgb(style.banner) }, { polys: at(BETA_TEXT), color: rgb(style.bannerText) });
  return paint(width, height, layers);
}

// ------------------------------------------------------------------------------------------------- encoders

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** RGBA → PNG (colour type 6, filter 0 per row). */
export function encodePng(rgba, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 32-bit BMP (DIB) image for an ICO entry: bottom-up BGRA plus an all-zero AND mask (alpha decides). */
function encodeIcoBmp(rgba, size) {
  const header = Buffer.alloc(40);
  const maskRow = Math.ceil(size / 32) * 4;
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(size * size * 4 + maskRow * size, 20);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const s = ((size - 1 - y) * size + x) * 4;
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  return Buffer.concat([header, pixels, Buffer.alloc(maskRow * size)]);
}

/** Windows .ico: PNG for 256 (Vista+), BMP below (NSIS and old shells). */
export function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  const blobs = images.map(({ size, rgba }) => (size >= 256 ? encodePng(rgba, size, size) : encodeIcoBmp(rgba, size)));
  let offset = 6 + dir.length;
  images.forEach(({ size }, k) => {
    const e = k * 16;
    dir[e] = size >= 256 ? 0 : size;
    dir[e + 1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, e + 4);
    dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(blobs[k].length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += blobs[k].length;
  });
  return Buffer.concat([header, dir, ...blobs]);
}

/** macOS .icns with PNG payloads (OSType per pixel size, @1x and @2x variants). */
export function encodeIcns(pngBySize) {
  const TYPES = [
    ['icp4', 16],
    ['icp5', 32],
    ['icp6', 64],
    ['ic07', 128],
    ['ic08', 256],
    ['ic09', 512],
    ['ic10', 1024],
    ['ic11', 32],
    ['ic12', 64],
    ['ic13', 256],
    ['ic14', 512],
  ];
  const entries = TYPES.filter(([, s]) => pngBySize.has(s)).map(([type, s]) => {
    const data = pngBySize.get(s);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(entries);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

// ------------------------------------------------------------------------------------------------- SVG sources

export function appIconSvg(side = 1024, style = ICON_STYLES.production) {
  const banner = style.banner
    ? [
        `    <clipPath id="page"><path d="${PAGE_OUTLINE_PATH}"/></clipPath>`,
        `    <rect y="${BANNER_TOP}" width="24" height="${24 - BANNER_TOP}" fill="${style.banner}" clip-path="url(#page)"/>`,
        `    <path fill="${style.bannerText}" d="${BETA_TEXT_PATH}"/>`,
      ]
    : [];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}" viewBox="0 0 ${side} ${side}">`,
    `  <title>${style.title}</title>`,
    `  <g transform="scale(${+(side / PAGE_BOX.size).toFixed(4)}) translate(${-PAGE_BOX.x} ${-PAGE_BOX.y})">`,
    `    <path fill="${style.cut}" d="${CUT_FILL_PATH}"/>`,
    `    <path fill="${style.page}" d="${MARK_PATH}"/>`,
    ...banner,
    `  </g>`,
    `</svg>`,
    '',
  ].join('\n');
}

export function faviconSvg() {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24">`,
    `  <style>path{fill:#0A0A0A}@media (prefers-color-scheme:dark){path{fill:#FFFFFF}}</style>`,
    `  <path d="${MARK_PATH}"/>`,
    `</svg>`,
    '',
  ].join('\n');
}

// ------------------------------------------------------------------------------------------------- Microsoft Store

/** The Microsoft Store package's scales (100 %, 200 %, 400 %) and the target sizes of its taskbar and Start icons. */
const STORE_SCALES = [100, 200, 400];
const STORE_TARGET_SIZES = [16, 24, 32, 48, 256];

/**
 * The image assets of the Microsoft Store package (D-53), for `appx/` (electron-builder's AppX target reads
 * `build/appx/`): `{ name, width, height, box, style }`, the page ({@link PAGE_BOX}) drawn at `box` px centred on the canvas.
 * The Store logo and the small app icon fill their canvas like the other icons; the Start tiles (150 × 150, 310 × 150)
 * keep the page to 60 % of their height, as Windows' tile guidelines ask. Windows picks the small icon (taskbar, Start's
 * app list) by target size and theme by itself: the `altform-unplated` files (a dark taskbar) are the inverted page,
 * the `altform-lightunplated` ones (a light taskbar) the black page. That is what src/main/window-icon.ts does by hand
 * for a copy installed by the website's installer, which Windows does not switch.
 */
export function storeAssets() {
  const assets = [];
  const add = (name, width, height, box, style = ICON_STYLES.production) => assets.push({ name, width, height, box: Math.round(box), style });
  for (const scale of STORE_SCALES) {
    const k = scale / 100;
    add(`StoreLogo.scale-${scale}.png`, 50 * k, 50 * k, 50 * k);
    add(`Square44x44Logo.scale-${scale}.png`, 44 * k, 44 * k, 44 * k);
    add(`Square150x150Logo.scale-${scale}.png`, 150 * k, 150 * k, 150 * k * 0.6);
    add(`Wide310x150Logo.scale-${scale}.png`, 310 * k, 150 * k, 150 * k * 0.6);
  }
  for (const size of STORE_TARGET_SIZES) {
    add(`Square44x44Logo.targetsize-${size}.png`, size, size, size);
    add(`Square44x44Logo.targetsize-${size}_altform-unplated.png`, size, size, size, ICON_STYLES.dark);
    add(`Square44x44Logo.targetsize-${size}_altform-lightunplated.png`, size, size, size);
  }
  return assets;
}

/** Writes the Microsoft Store package's assets ({@link storeAssets}) into `dir`. */
function writeStoreAssets(dir) {
  mkdirSync(dir, { recursive: true });
  for (const { name, width, height, box, style } of storeAssets())
    writeFileSync(join(dir, name), encodePng(renderAppIconOn(width, height, box, style), width, height));
}

// ------------------------------------------------------------------------------------------------- main

/** Writes one channel's app icons (svg, png, icons/, ico, icns) into `dir`; `windowOnly`: svg, png and ico alone. */
function writeAppIcons(dir, style, windowOnly = false) {
  mkdirSync(windowOnly ? dir : join(dir, 'icons'), { recursive: true });
  writeFileSync(join(dir, 'icon.svg'), appIconSvg(1024, style));

  const board = new Map();
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) board.set(size, renderAppIcon(size, size, style));
  writeFileSync(join(dir, 'icon.png'), encodePng(board.get(1024), 1024, 1024));
  writeFileSync(join(dir, 'icon.ico'), encodeIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, rgba: board.get(size) }))));
  if (windowOnly) return;
  for (const size of [16, 32, 48, 64, 128, 256, 512, 1024]) writeFileSync(join(dir, 'icons', `${size}x${size}.png`), encodePng(board.get(size), size, size));

  // macOS: the icon sits on Apple's icon grid (824 of 1024, i.e. 100/1024 margin on every side).
  const mac = new Map();
  for (const size of [16, 32, 64, 128, 256, 512, 1024]) mac.set(size, encodePng(renderAppIcon(size, Math.round((size * 824) / 1024), style), size, size));
  writeFileSync(join(dir, 'icon.icns'), encodeIcns(mac));
}

function main() {
  const t0 = Date.now();
  writeAppIcons(OUT, ICON_STYLES.production);
  writeAppIcons(join(OUT, 'dark'), ICON_STYLES.dark, true);
  writeAppIcons(join(OUT, 'beta'), ICON_STYLES.beta);
  writeAppIcons(join(OUT, 'beta', 'dark'), ICON_STYLES.betaDark, true);
  writeFileSync(join(OUT, 'favicon.svg'), faviconSvg());
  writeStoreAssets(join(OUT, 'appx'));
  console.log(`icons written to ${OUT} in ${Date.now() - t0} ms`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
