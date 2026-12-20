import type { ImageData } from '@gitedit/ai';
import type { AiMedia } from './env';

/**
 * Images and documents for the model (FR-AI-19), in the renderer: images are decoded and scaled down with the
 * browser's own decoders (`createImageBitmap`, `OffscreenCanvas`), SVG is drawn through an `<img>` (data URL, no
 * network: the app's CSP and the SVG-as-image rules block external references), and PDFs give their text through
 * {@link extractPdfText}. Where a decoder is missing (tests), small images go as they are.
 */
export function createBrowserMedia(): AiMedia {
  return {
    async image(bytes, mime, maxSide) {
      const original = (): (ImageData & { width: number; height: number }) | null =>
        bytes.length <= MAX_UNSCALED_BYTES && isModelImage(mime) ? { mediaType: mime, data: toBase64(bytes), width: 0, height: 0 } : null;
      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return original();
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
      } catch {
        return null;
      }
      try {
        const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height, 1));
        if (scale === 1 && bytes.length <= MAX_UNSCALED_BYTES && isModelImage(mime))
          return { mediaType: mime, data: toBase64(bytes), width: bitmap.width, height: bitmap.height };
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext('2d');
        if (!ctx) return original();
        ctx.drawImage(bitmap, 0, 0, w, h);
        const type = mime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
        const blob = await canvas.convertToBlob({ type, quality: 0.85 });
        return { mediaType: type, data: toBase64(new Uint8Array(await blob.arrayBuffer())), width: w, height: h };
      } finally {
        bitmap.close();
      }
    },
    async rasterizeSvg(svg, maxSide) {
      if (typeof document === 'undefined' || typeof Image !== 'function') return null;
      try {
        const img = new Image();
        img.decoding = 'async';
        img.src = `data:image/svg+xml;base64,${toBase64(new TextEncoder().encode(svg))}`;
        await img.decode();
        const w0 = img.naturalWidth || 800;
        const h0 = img.naturalHeight || 600;
        const scale = Math.min(1, maxSide / Math.max(w0, h0));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w0 * scale));
        canvas.height = Math.max(1, Math.round(h0 * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const url = canvas.toDataURL('image/png');
        const data = url.slice(url.indexOf(',') + 1);
        return data ? { mediaType: 'image/png', data } : null;
      } catch {
        return null;
      }
    },
    pdfText: (bytes) => extractPdfText(bytes),
  };
}

/** Images up to this size go to the model unchanged when they are small enough on screen. */
const MAX_UNSCALED_BYTES = 3_500_000;

function isModelImage(mime: string): mime is ImageData['mediaType'] {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp';
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * The text of a PDF, best effort and without a PDF library: the content streams (inflated where `FlateDecode`d) are
 * scanned for text-showing operators (`Tj`, `TJ`, `'`, `"`); line moves become line breaks. Fonts with custom
 * encodings give no readable text; `null` then (and for files without any).
 */
export async function extractPdfText(bytes: Uint8Array, maxChars = 200_000): Promise<string | null> {
  if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) return null;
  const raw = latin1(bytes);
  const out: string[] = [];
  let total = 0;
  const re = /stream\r?\n/g;
  for (let m = re.exec(raw); m && total < maxChars; m = re.exec(raw)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    const dict = raw.slice(Math.max(0, raw.lastIndexOf('<<', m.index)), m.index);
    let data = bytes.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      // The line break before `endstream` is not part of the data (PDF 32000-1, 7.3.8.1), and browsers refuse bytes after
      // the end of the compressed data; the data as it is when there is no line break or it belongs to the data.
      const trimmed = data.subarray(0, data.length - (data.at(-1) === 0x0a ? (data.at(-2) === 0x0d ? 2 : 1) : data.at(-1) === 0x0d ? 1 : 0));
      const inflated = (await inflate(trimmed)) ?? (trimmed.length < data.length ? await inflate(data) : null);
      if (!inflated) continue;
      data = inflated;
    } else if (/\/Filter/.test(dict)) continue;
    const text = textOperators(latin1(data));
    if (text.trim()) {
      out.push(text);
      total += text.length;
    }
    re.lastIndex = end;
  }
  const joined = out
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!/[A-Za-zÀ-ɏ]{2}/.test(joined)) return null;
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
}

async function inflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function') return null;
  try {
    const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/** The strings shown by text operators in one content stream, with line breaks for line moves. */
function textOperators(content: string): string {
  const parts: string[] = [];
  let i = 0;
  const strings: string[] = [];
  while (i < content.length) {
    const c = content[i]!;
    if (c === '(') {
      const [s, next] = literal(content, i);
      strings.push(s);
      i = next;
      continue;
    }
    if (c === '<' && content[i + 1] !== '<') {
      const close = content.indexOf('>', i);
      i = close < 0 ? content.length : close + 1;
      continue;
    }
    if (/[A-Za-z'"*]/.test(c)) {
      const op = /^[A-Za-z'"*]+/.exec(content.slice(i, i + 4))![0];
      if (op === 'Tj' || op === 'TJ' || op === "'" || op === '"') {
        if (op === "'" || op === '"') parts.push('\n');
        parts.push(strings.join(''));
      } else if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'ET') parts.push('\n');
      strings.length = 0;
      i += op.length;
      continue;
    }
    i++;
  }
  return parts.join('').replace(/\n+/g, '\n');
}

/** A PDF literal string starting at `start` (`(`): its text and the index after it. */
function literal(s: string, start: number): [string, number] {
  let depth = 0;
  let out = '';
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\') {
      const n = s[i + 1] ?? '';
      if (/[0-7]/.test(n)) {
        const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4))![0];
        out += String.fromCharCode(parseInt(oct, 8));
        i += oct.length;
      } else {
        out += n === 'n' ? '\n' : n === 'r' ? '' : n === 't' ? '\t' : n === 'b' || n === 'f' ? '' : n === '\n' || n === '\r' ? '' : n;
        i++;
      }
      continue;
    }
    if (c === '(') {
      depth++;
      if (depth === 1) continue;
    } else if (c === ')') {
      depth--;
      if (depth === 0) return [out, i + 1];
    }
    out += c;
  }
  return [out, s.length];
}
