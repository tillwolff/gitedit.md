import { GitEditError } from '@gitedit/platform';
import { inflateZlib, latin1, utf8 } from './bytes';

/**
 * PNG chunks for `.drawio.png` (IMPLEMENTATION 3.9 rule 5): draw.io stores the diagram as a `tEXt` chunk named
 * `mxfile` holding URI-encoded XML. The reader also accepts `zTXt` and `iTXt` (image optimizers rewrite chunks) and
 * the legacy keyword `mxGraphModel`. The writer replaces the payload and fixes the CRC; image data is never touched.
 */
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const KEYWORDS = new Set(['mxfile', 'mxGraphModel']);

export interface PngChunk {
  readonly type: string;
  /** Offset of the chunk (its length field) in the file. */
  readonly offset: number;
  readonly data: Uint8Array;
}

export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && SIGNATURE.every((b, i) => bytes[i] === b);
}

/** Lists the chunks; throws `PARSE_ERROR` for truncated files. */
export function readPngChunks(bytes: Uint8Array): PngChunk[] {
  if (!isPng(bytes)) throw new GitEditError('PARSE_ERROR', 'The file is not a PNG image.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: PngChunk[] = [];
  let p = 8;
  while (p + 12 <= bytes.length) {
    const len = view.getUint32(p);
    if (p + 12 + len > bytes.length) throw new GitEditError('PARSE_ERROR', 'The PNG image is truncated.');
    const type = latin1(bytes.subarray(p + 4, p + 8));
    chunks.push({ type, offset: p, data: bytes.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return chunks;
}

/** Width and height from `IHDR`. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const ihdr = readPngChunks(bytes).find((c) => c.type === 'IHDR');
  if (!ihdr || ihdr.data.length < 8) throw new GitEditError('PARSE_ERROR', 'The PNG image has no header.');
  const v = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength);
  return { width: v.getUint32(0), height: v.getUint32(4) };
}

/** The diagram XML embedded in a PNG, or `null` if there is none. */
export async function readPngDiagram(bytes: Uint8Array): Promise<string | null> {
  for (const c of readPngChunks(bytes)) {
    const nul = c.data.indexOf(0);
    if (nul < 0) continue;
    const keyword = latin1(c.data.subarray(0, nul));
    if (!KEYWORDS.has(keyword)) continue;
    let value: string;
    if (c.type === 'tEXt') value = latin1(c.data.subarray(nul + 1));
    else if (c.type === 'zTXt') value = latin1(await inflateZlib(c.data.subarray(nul + 2)));
    else if (c.type === 'iTXt') {
      const compressed = c.data[nul + 1] === 1;
      // keyword NUL flag method language NUL translated NUL text
      let q = nul + 3;
      q = c.data.indexOf(0, q) + 1;
      q = c.data.indexOf(0, q) + 1;
      if (q <= 0) continue;
      const raw = c.data.subarray(q);
      value = utf8(compressed ? await inflateZlib(raw) : raw);
    } else continue;
    try {
      return value.trimStart().startsWith('<') ? value : decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

/**
 * Returns a copy of `bytes` whose diagram chunk holds `xml` (URI-encoded, uncompressed `tEXt`, as draw.io writes
 * it). An existing diagram chunk is replaced in place; otherwise the chunk goes right after `IHDR`.
 */
export function writePngDiagram(bytes: Uint8Array, xml: string): Uint8Array {
  const chunks = readPngChunks(bytes);
  const encoded = encodeURIComponent(xml);
  const keyword = 'mxfile';
  const data = new Uint8Array(keyword.length + 1 + encoded.length);
  for (let i = 0; i < keyword.length; i++) data[i] = keyword.charCodeAt(i);
  for (let i = 0; i < encoded.length; i++) data[keyword.length + 1 + i] = encoded.charCodeAt(i);
  const chunk = makeChunk('tEXt', data);
  const existing = chunks.find((c) => {
    if (c.type !== 'tEXt' && c.type !== 'zTXt' && c.type !== 'iTXt') return false;
    const nul = c.data.indexOf(0);
    return nul > 0 && KEYWORDS.has(latin1(c.data.subarray(0, nul)));
  });
  const ihdr = chunks[0];
  if (!ihdr || ihdr.type !== 'IHDR') throw new GitEditError('PARSE_ERROR', 'The PNG image has no header.');
  const cut = existing
    ? { at: existing.offset, end: existing.offset + 12 + existing.data.length }
    : { at: ihdr.offset + 12 + ihdr.data.length, end: ihdr.offset + 12 + ihdr.data.length };
  const out = new Uint8Array(bytes.length - (cut.end - cut.at) + chunk.length);
  out.set(bytes.subarray(0, cut.at), 0);
  out.set(chunk, cut.at);
  out.set(bytes.subarray(cut.end), cut.at + chunk.length);
  return out;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

let table: Uint32Array | null = null;

export function crc32(bytes: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of bytes) crc = table[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * The longest side, in pixels, of a canvas draw.io draws a PNG on (`Editor.getMaxCanvasScale`: 16,384, Firefox 8,192).
 * A larger image is drawn at a smaller scale.
 */
export const MAX_CANVAS_SIDE = 16_384;

/**
 * Whether draw.io drew a PNG export smaller than asked (B6, IMPLEMENTATION 3.9 "Known bugs"): browsers cannot draw
 * canvases over 64 megapixels or `maxSide` pixels per side, so draw.io lowers the scale on its own and says nothing.
 * `used` is the scale draw.io reports for the export (lowered for the area limit); an image as long as `maxSide` was cut
 * to the side limit.
 */
export function pngExportDownscaled(png: Uint8Array, o: { readonly asked: number; readonly used?: number; readonly maxSide?: number }): boolean {
  if (o.used !== undefined && o.used < o.asked * (1 - 1e-9)) return true;
  if (!isPng(png)) return false;
  try {
    const { width, height } = pngSize(png);
    return Math.max(width, height) >= (o.maxSide ?? MAX_CANVAS_SIDE);
  } catch {
    return false; // Not readable: the write's own checks report it.
  }
}
