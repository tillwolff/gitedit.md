// Binary and diagram assets: a tiny PNG encoder (stored deflate blocks, so the bytes do not
// depend on the zlib version) and draw.io SVG files with the diagram XML embedded.

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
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

/** zlib stream made of stored (uncompressed) deflate blocks. */
function zlibStored(data) {
  const parts = [Buffer.from([0x78, 0x01])];
  for (let i = 0; i < data.length; i += 65535) {
    const end = Math.min(i + 65535, data.length);
    const hdr = Buffer.alloc(5);
    hdr[0] = end === data.length ? 1 : 0;
    hdr.writeUInt16LE(end - i, 1);
    hdr.writeUInt16LE(~(end - i) & 0xffff, 3);
    parts.push(hdr, data.subarray(i, end));
  }
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i += 1) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  const ad = Buffer.alloc(4);
  ad.writeUInt32BE(((b << 16) | a) >>> 0);
  parts.push(ad);
  return Buffer.concat(parts);
}

/** A grayscale canvas with a few drawing primitives. */
export class Canvas {
  constructor(w, h, bg = 255) {
    this.w = w;
    this.h = h;
    this.px = Buffer.alloc(w * h, bg);
  }
  set(x, y, v) {
    if (x >= 0 && y >= 0 && x < this.w && y < this.h) this.px[y * this.w + x] = v;
  }
  fillRect(x, y, w, h, v) {
    for (let j = y; j < y + h; j += 1) for (let i = x; i < x + w; i += 1) this.set(i, j, v);
  }
  box(x, y, w, h, { fill = 245, stroke = 10, line = 2 } = {}) {
    this.fillRect(x, y, w, h, stroke);
    this.fillRect(x + line, y + line, w - 2 * line, h - 2 * line, fill);
  }
  hline(x1, x2, y, v = 10, t = 2) {
    this.fillRect(Math.min(x1, x2), y - (t >> 1), Math.abs(x2 - x1) + 1, t, v);
  }
  vline(x, y1, y2, v = 10, t = 2) {
    this.fillRect(x - (t >> 1), Math.min(y1, y2), t, Math.abs(y2 - y1) + 1, v);
  }
  dashedH(x1, x2, y, v = 90) {
    for (let x = x1; x <= x2; x += 8) this.hline(x, Math.min(x + 4, x2), y, v);
  }
  arrowRight(x, y, v = 10) {
    for (let i = 0; i < 7; i += 1) this.fillRect(x - i, y - i, 1, 2 * i + 1, v);
  }
  diamond(cx, cy, r, { fill = 235, stroke = 10 } = {}) {
    for (let dy = -r; dy <= r; dy += 1) {
      const half = r - Math.abs(dy);
      for (let dx = -half; dx <= half; dx += 1) {
        const edge = Math.abs(dx) >= half - 1;
        this.set(cx + dx, cy + dy, edge ? stroke : fill);
      }
    }
  }
  /** Placeholder "text": short dark bars, like a blurred label. */
  label(x, y, w, v = 110) {
    this.fillRect(x, y, w, 4, v);
  }
  png() {
    const raw = Buffer.alloc((this.w + 1) * this.h);
    for (let y = 0; y < this.h; y += 1) {
      raw[y * (this.w + 1)] = 0;
      this.px.copy(raw, y * (this.w + 1) + 1, y * this.w, (y + 1) * this.w);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0);
    ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 0; // grayscale
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlibStored(raw)), chunk('IEND', Buffer.alloc(0))]);
  }
}

/** Screenshot-like render of the deploy pipeline (merge -> build -> staging -> smoke -> prod / rollback). */
export function pipelinePng() {
  const c = new Canvas(640, 134);
  const y = 40;
  const boxes = [
    [16, 'merge'],
    [136, 'build'],
    [256, 'staging'],
  ];
  for (const [x] of boxes) {
    c.box(x, y, 96, 40);
    c.label(x + 18, y + 18, 60);
  }
  c.hline(112, 132, y + 20);
  c.arrowRight(135, y + 20);
  c.hline(232, 252, y + 20);
  c.arrowRight(255, y + 20);
  c.hline(352, 380, y + 20);
  c.arrowRight(383, y + 20);
  c.diamond(420, y + 20, 34);
  c.label(404, y + 18, 32);
  // pass -> production
  c.hline(454, 506, y + 20);
  c.arrowRight(509, y + 20);
  c.box(512, y, 112, 40, { fill: 230 });
  c.label(532, y + 18, 72);
  // fail -> roll back (dashed)
  c.vline(420, y + 54, y + 74, 90);
  c.dashedH(420, 506, y + 74, 90);
  c.arrowRight(509, y + 74, 90);
  c.box(512, y + 58, 112, 32, { fill: 250, stroke: 90 });
  c.label(532, y + 72, 60, 150);
  return c.png();
}

/** Small illustration for the style guide: three heading bars of decreasing size. */
export function headingLevelsPng() {
  const c = new Canvas(96, 64);
  c.fillRect(8, 8, 64, 10, 20);
  c.fillRect(8, 26, 48, 7, 70);
  c.fillRect(8, 41, 36, 5, 120);
  c.fillRect(8, 52, 72, 2, 190);
  return c.png();
}

// ---------------------------------------------------------------------------------------------
// draw.io SVG

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * A .drawio.svg: an SVG image with the uncompressed mxfile XML in the `content` attribute.
 * @param {{id: string, nodes: Array<{id: string, label: string, x: number, y: number, w?: number, h?: number, shape?: string}>, edges: Array<[string, string, string?]>, modified: string}} d
 */
export function drawioSvg(d) {
  const W = 120;
  const H = 48;
  const cells = [`<mxCell id="0"/>`, `<mxCell id="1" parent="0"/>`];
  const shapes = [];
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  for (const n of d.nodes) {
    const w = n.w ?? W;
    const h = n.h ?? H;
    const style =
      n.shape === 'cylinder'
        ? 'shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;size=10;fillColor=#FFFFFF;strokeColor=#0A0A0A;'
        : 'rounded=1;whiteSpace=wrap;html=1;fillColor=#FFFFFF;strokeColor=#0A0A0A;';
    cells.push(
      `<mxCell id="${n.id}" value="${esc(n.label)}" style="${esc(style)}" vertex="1" parent="1">` +
        `<mxGeometry x="${n.x}" y="${n.y}" width="${w}" height="${h}" as="geometry"/></mxCell>`,
    );
    const rx = n.shape === 'cylinder' ? 18 : 7;
    shapes.push(
      `<g data-cell-id="${n.id}"><rect x="${n.x + 0.5}" y="${n.y + 0.5}" width="${w}" height="${h}" rx="${rx}" ry="${rx}" fill="#ffffff" stroke="#0a0a0a" pointer-events="all"/>` +
        `<text x="${n.x + w / 2 + 0.5}" y="${n.y + h / 2 + 5}" fill="#0a0a0a" font-family="Helvetica" font-size="13px" text-anchor="middle">${esc(n.label)}</text></g>`,
    );
  }
  d.edges.forEach(([from, to, label], i) => {
    const a = byId.get(from);
    const b = byId.get(to);
    const id = `e${i + 1}`;
    cells.push(
      `<mxCell id="${id}" value="${esc(label ?? '')}" style="endArrow=block;html=1;rounded=0;strokeColor=#0A0A0A;" edge="1" parent="1" source="${from}" target="${to}">` +
        `<mxGeometry relative="1" as="geometry"/></mxCell>`,
    );
    const x1 = a.x + (a.w ?? W) / 2;
    const y1 = a.y + (a.h ?? H);
    const x2 = b.x + (b.w ?? W) / 2;
    const y2 = b.y;
    shapes.push(
      `<g data-cell-id="${id}"><path d="M ${x1 + 0.5} ${y1 + 0.5} L ${x2 + 0.5} ${y2 - 5.5}" fill="none" stroke="#0a0a0a" stroke-miterlimit="10" pointer-events="stroke"/>` +
        `<path d="M ${x2 + 0.5} ${y2 + 0.5} L ${x2 - 3.5} ${y2 - 7.5} L ${x2 + 4.5} ${y2 - 7.5} Z" fill="#0a0a0a" stroke="#0a0a0a"/></g>`,
    );
  });
  const maxX = Math.max(...d.nodes.map((n) => n.x + (n.w ?? W))) + 1;
  const maxY = Math.max(...d.nodes.map((n) => n.y + (n.h ?? H))) + 1;
  const model =
    `<mxGraphModel dx="1000" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" pageWidth="827" pageHeight="1169" math="0" shadow="0">` +
    `<root>${cells.join('')}</root></mxGraphModel>`;
  const mxfile =
    `<mxfile host="Electron" modified="${d.modified}" agent="GitEdit.md fixture" version="24.7.17" type="device">` +
    `<diagram id="${d.id}" name="Page-1">${model}</diagram></mxfile>`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" width="${maxX}px" height="${maxY}px" viewBox="-0.5 -0.5 ${maxX} ${maxY}" content="${esc(mxfile)}">` +
    `<defs/><g>${shapes.join('')}</g></svg>\n`
  );
}

/** Architecture overview diagram, version 1 (June) and version 2 (August, adds search). */
export function overviewDrawio(version) {
  const nodes = [
    { id: 'web', label: 'Web client', x: 220, y: 0 },
    { id: 'gw', label: 'API gateway', x: 220, y: 90 },
    { id: 'api', label: 'api', x: 80, y: 180 },
    { id: 'worker', label: 'worker', x: 360, y: 180 },
    { id: 'pg', label: 'Postgres', x: 220, y: 280, h: 64, shape: 'cylinder' },
  ];
  const edges = [
    ['web', 'gw'],
    ['gw', 'api'],
    ['gw', 'worker'],
    ['api', 'pg', 'events'],
    ['worker', 'pg'],
  ];
  if (version >= 2) {
    nodes.push({ id: 'search', label: 'search', x: 500, y: 90 });
    edges.push(['search', 'worker']);
  }
  return drawioSvg({
    id: 'platform-overview',
    nodes,
    edges,
    modified: version >= 2 ? '2026-08-05T15:02:11.000Z' : '2026-06-16T14:10:37.000Z',
  });
}
