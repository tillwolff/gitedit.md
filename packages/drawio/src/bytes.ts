/**
 * Byte helpers for diagram files: base64, UTF-8, and the deflate variants draw.io uses (raw deflate for compressed
 * pages, zlib for `zTXt`/`iTXt` PNG chunks). Uses the platform's `CompressionStream`, available in browsers, workers
 * and Node 22, so no compression library is needed.
 */

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
}

const utf8Decoder = new TextDecoder('utf-8');
const utf8Encoder = new TextEncoder();

/** UTF-8 bytes → string without a BOM. */
export function utf8(bytes: Uint8Array): string {
  const s = utf8Decoder.decode(bytes);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

export function toUtf8(s: string): Uint8Array {
  return utf8Encoder.encode(s);
}

/** Latin-1 (PNG text chunk keywords and `tEXt` values are ISO 8859-1). */
export function latin1(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

async function transform(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

export const inflateRaw = (bytes: Uint8Array): Promise<Uint8Array> => transform(bytes, new DecompressionStream('deflate-raw'));
export const deflateRaw = (bytes: Uint8Array): Promise<Uint8Array> => transform(bytes, new CompressionStream('deflate-raw'));
export const inflateZlib = (bytes: Uint8Array): Promise<Uint8Array> => transform(bytes, new DecompressionStream('deflate'));

/** draw.io's `Graph.decompress`: base64 → raw inflate → URI-decoded XML. */
export async function decompressDiagram(data: string): Promise<string> {
  const inflated = latin1(await inflateRaw(base64ToBytes(data.trim())));
  return decodeURIComponent(inflated);
}

/** draw.io's `Graph.compress`: URI-encoded XML → raw deflate → base64. */
export async function compressDiagram(xml: string): Promise<string> {
  const encoded = encodeURIComponent(xml);
  const bytes = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) bytes[i] = encoded.charCodeAt(i);
  return bytesToBase64(await deflateRaw(bytes));
}
