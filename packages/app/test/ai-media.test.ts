import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserMedia, extractPdfText, toBase64 } from '../src/services/ai/media';

/**
 * Images and documents for the model (FR-AI-19, #188): which images go unchanged, which are scaled down and re-encoded,
 * SVG drawn from a data URL only, and the text of PDFs without a PDF library. The browser's decoders
 * (`createImageBitmap`, `OffscreenCanvas`, `<img>`) are stand-ins here, so the tests see what the media layer asks
 * of them; real decoding is the browser's.
 */
afterEach(() => {
  vi.unstubAllGlobals();
});

const utf8 = (t: string) => new TextEncoder().encode(t);
const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
/** Images up to this size go unchanged (media.ts `MAX_UNSCALED_BYTES`). */
const MAX_UNSCALED = 3_500_000;

describe('toBase64', () => {
  it('encodes any bytes, also more than one chunk of them', () => {
    expect(toBase64(utf8('hello'))).toBe('aGVsbG8=');
    expect(toBase64(new Uint8Array(0))).toBe('');
    const big = Uint8Array.from({ length: 0x8000 * 2 + 7 }, (_, i) => (i * 31) & 0xff);
    expect(fromBase64(toBase64(big))).toEqual(big);
  });
});

describe('images for the model (FR-AI-19, #188)', () => {
  it('without the browser decoders, sends small images of the types models take as they are', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const media = createBrowserMedia();
    expect(await media.image(PNG, 'image/png', 1568)).toEqual({ mediaType: 'image/png', data: toBase64(PNG), width: 0, height: 0 });
    // Types models do not take, and files too large to send unscaled, are not sent.
    expect(await media.image(PNG, 'image/bmp', 1568)).toBeNull();
    expect(await media.image(PNG, 'image/svg+xml', 1568)).toBeNull();
    expect(await media.image(new Uint8Array(MAX_UNSCALED + 1), 'image/png', 1568)).toBeNull();
  });

  /** `createImageBitmap` and `OffscreenCanvas` that report an image of `w` × `h` and record what is drawn. */
  function stubDecoders(w: number, h: number, o: { decodeFails?: boolean; noContext?: boolean; encodeFails?: boolean } = {}) {
    const seen = {
      closed: 0,
      canvas: [] as [number, number][],
      drawn: [] as [number, number][],
      encoded: [] as { type: string; quality: number }[],
      blobs: [] as Blob[],
    };
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (blob: Blob) => {
        seen.blobs.push(blob);
        if (o.decodeFails) throw new Error('InvalidStateError: the image can not be decoded');
        return { width: w, height: h, close: () => void seen.closed++ };
      }),
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(cw: number, ch: number) {
          seen.canvas.push([cw, ch]);
        }
        getContext() {
          return o.noContext ? null : { drawImage: (_b: unknown, _x: number, _y: number, dw: number, dh: number) => void seen.drawn.push([dw, dh]) };
        }
        async convertToBlob(opts: { type: string; quality: number }) {
          if (o.encodeFails) throw new Error('encode failed');
          seen.encoded.push(opts);
          return new Blob([utf8(`encoded ${opts.type}`)]);
        }
      },
    );
    return seen;
  }

  it('sends an image that fits unchanged, with its size, without re-encoding it', async () => {
    const seen = stubDecoders(800, 600);
    const r = await createBrowserMedia().image(PNG, 'image/png', 1568);
    expect(r).toEqual({ mediaType: 'image/png', data: toBase64(PNG), width: 800, height: 600 });
    expect(seen.canvas).toEqual([]);
    expect(seen.closed).toBe(1);
    expect(seen.blobs[0]!.type).toBe('image/png');
  });

  it('scales a large image down to the longest side, keeping its shape; PNG for all but JPEG', async () => {
    const seen = stubDecoders(4000, 1000);
    const png = await createBrowserMedia().image(PNG, 'image/webp', 1000);
    expect(png).toEqual({ mediaType: 'image/png', data: toBase64(utf8('encoded image/png')), width: 1000, height: 250 });
    expect(seen.canvas).toEqual([[1000, 250]]);
    expect(seen.drawn).toEqual([[1000, 250]]);
    const jpeg = await createBrowserMedia().image(PNG, 'image/jpeg', 1000);
    expect(jpeg?.mediaType).toBe('image/jpeg');
    expect(seen.encoded).toEqual([
      { type: 'image/png', quality: 0.85 },
      { type: 'image/jpeg', quality: 0.85 },
    ]);
    expect(seen.closed).toBe(2);
  });

  it('re-encodes an image that fits on screen but is too large to send, or of a type models do not take', async () => {
    const seen = stubDecoders(10, 4000);
    const tall = await createBrowserMedia().image(new Uint8Array(MAX_UNSCALED + 1), 'image/png', 1568);
    expect(tall).toMatchObject({ mediaType: 'image/png', width: 4, height: 1568 });
    stubDecoders(1, 1);
    const bmp = await createBrowserMedia().image(PNG, 'image/bmp', 1568);
    expect(bmp).toMatchObject({ mediaType: 'image/png', width: 1, height: 1 });
    expect(seen.canvas).toEqual([[4, 1568]]);
  });

  it('never makes a canvas of zero pixels', async () => {
    const seen = stubDecoders(100_000, 1);
    expect(await createBrowserMedia().image(PNG, 'image/png', 1000)).toMatchObject({ width: 1000, height: 1 });
    expect(seen.canvas).toEqual([[1000, 1]]);
  });

  it('gives nothing for bytes the browser can not decode', async () => {
    stubDecoders(0, 0, { decodeFails: true });
    expect(await createBrowserMedia().image(utf8('not an image'), 'image/png', 1568)).toBeNull();
  });

  it('falls back to the image as it is without a 2D context, and frees the bitmap when encoding fails', async () => {
    const noContext = stubDecoders(4000, 3000, { noContext: true });
    expect(await createBrowserMedia().image(PNG, 'image/png', 1568)).toEqual({ mediaType: 'image/png', data: toBase64(PNG), width: 0, height: 0 });
    expect(noContext.closed).toBe(1);
    const failing = stubDecoders(4000, 3000, { encodeFails: true });
    await expect(createBrowserMedia().image(PNG, 'image/png', 1568)).rejects.toThrow('encode failed');
    expect(failing.closed).toBe(1);
  });
});

describe('SVG drawn for the model (FR-AI-19, #188)', () => {
  /** An `<img>` that decodes to `w` × `h` (or fails), and a canvas that records what is drawn. */
  function stubSvg(w: number, h: number, o: { decodeFails?: boolean; noContext?: boolean; dataUrl?: string } = {}) {
    const seen = { src: [] as string[], size: [] as [number, number][], fill: [] as string[] };
    vi.stubGlobal(
      'Image',
      class {
        decoding = '';
        src = '';
        naturalWidth = w;
        naturalHeight = h;
        async decode() {
          seen.src.push(this.src);
          if (o.decodeFails) throw new Error('EncodingError');
        }
      },
    );
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement(tag);
      const canvas = {
        width: 0,
        height: 0,
        getContext: () =>
          o.noContext
            ? null
            : {
                set fillStyle(v: string) {
                  seen.fill.push(v);
                },
                fillRect: () => {},
                drawImage: () => void seen.size.push([canvas.width, canvas.height]),
              },
        toDataURL: (type: string) => o.dataUrl ?? `data:${type};base64,UE5H`,
      };
      return canvas;
    }) as typeof document.createElement);
    return seen;
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('draws the SVG from a data URL on white, scaled to the longest side', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="3200" height="1600"><text>Größe</text></svg>';
    const seen = stubSvg(3200, 1600);
    expect(await createBrowserMedia().rasterizeSvg(svg, 1600)).toEqual({ mediaType: 'image/png', data: 'UE5H' });
    // No network: the SVG goes as a data URL, its text intact.
    expect(seen.src).toHaveLength(1);
    expect(seen.src[0]).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(new TextDecoder().decode(fromBase64(seen.src[0]!.slice(seen.src[0]!.indexOf(',') + 1)))).toBe(svg);
    expect(seen.size).toEqual([[1600, 800]]);
    expect(seen.fill).toEqual(['#ffffff']);
  });

  it('uses 800 × 600 for an SVG without a size, and never scales up', async () => {
    const seen = stubSvg(0, 0);
    await createBrowserMedia().rasterizeSvg('<svg/>', 1568);
    expect(seen.size).toEqual([[800, 600]]);
  });

  it('gives nothing when the SVG can not be drawn or the canvas gives no image', async () => {
    stubSvg(10, 10, { decodeFails: true });
    expect(await createBrowserMedia().rasterizeSvg('<svg><broken', 100)).toBeNull();
    vi.restoreAllMocks();
    stubSvg(10, 10, { noContext: true });
    expect(await createBrowserMedia().rasterizeSvg('<svg/>', 100)).toBeNull();
    vi.restoreAllMocks();
    stubSvg(10, 10, { dataUrl: 'data:,' });
    expect(await createBrowserMedia().rasterizeSvg('<svg/>', 100)).toBeNull();
  });

  it('gives nothing where there is no document to draw in (a worker)', async () => {
    vi.stubGlobal('Image', undefined);
    expect(await createBrowserMedia().rasterizeSvg('<svg/>', 100)).toBeNull();
  });
});

describe('the text of PDFs (FR-AI-19, #188)', () => {
  /** A PDF with the given content streams (`flate`: compressed with deflate, as most PDFs are). */
  async function pdf(
    streams: readonly (string | { readonly flate: string; readonly eol?: string } | { readonly filter: string; readonly data: string })[],
  ): Promise<Uint8Array> {
    const parts: Uint8Array[] = [utf8('%PDF-1.4\n')];
    for (const [i, s] of streams.entries()) {
      if (typeof s === 'string') parts.push(utf8(`${i + 1} 0 obj\n<< /Length ${s.length} >>\nstream\n${s}\nendstream\nendobj\n`));
      else if ('flate' in s) {
        const data = new Uint8Array(await new Response(new Blob([utf8(s.flate)]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
        parts.push(utf8(`${i + 1} 0 obj\n<< /Length ${data.length} /Filter /FlateDecode >>\nstream\r\n`), data, utf8(`${s.eol ?? '\n'}endstream\nendobj\n`));
      } else parts.push(utf8(`${i + 1} 0 obj\n<< /Filter ${s.filter} >>\nstream\n${s.data}\nendstream\nendobj\n`));
    }
    parts.push(utf8('%%EOF\n'));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) out.set(p, (at += p.length) - p.length);
    return out;
  }

  it('reads the strings of the text operators, with line breaks for line moves', async () => {
    const bytes = await pdf(['BT /F1 12 Tf 72 712 Td (Deploy guide) Tj 0 -14 Td [(Run the ) -250 (sm) 20 (oke tests.)] TJ ET', "BT (Second page) ' ET"]);
    // The parts of a TJ array are one string (its numbers only move the glyphs); each stream is a paragraph.
    expect(await extractPdfText(bytes)).toBe('Deploy guide\nRun the smoke tests.\n\nSecond page');
    // The media layer gives the same text.
    expect(await createBrowserMedia().pdfText(bytes)).toBe('Deploy guide\nRun the smoke tests.\n\nSecond page');
  });

  it('reads compressed streams and skips streams it can not decode', async () => {
    const bytes = await pdf([
      { flate: 'BT (Compressed text) Tj ET' },
      { filter: '/DCTDecode', data: 'BT (inside a JPEG) Tj ET' },
      { filter: '/FlateDecode', data: 'not deflate data' },
      'BT (Plain text) Tj ET',
    ]);
    expect(await extractPdfText(bytes)).toBe('Compressed text\n\nPlain text');
  });

  it('reads compressed streams with the line break PDF writers put before endstream (regression, #188)', async () => {
    // Regression: the line break was inflated with the data, which browsers refuse, so most PDFs gave no text.
    for (const eol of ['\n', '\r\n', '\r', '']) expect(await extractPdfText(await pdf([{ flate: 'BT (Compressed text) Tj ET', eol }]))).toBe('Compressed text');
  });

  it('reads escapes, octal codes and nested parentheses in strings, and skips hex strings', async () => {
    const bytes = await pdf(['BT (a \\(b\\) c\\\\d) Tj T* (\\101\\102C (nested) tab\\there) Tj T* <48656c6c6f> Tj (end) Tj ET']);
    expect(await extractPdfText(bytes)).toBe('a (b) c\\d\nABC (nested) tab\there\nend');
  });

  it('gives nothing for files that are not PDFs or have no readable text', async () => {
    expect(await extractPdfText(utf8('PK\u0003\u0004 a zip file'))).toBeNull();
    expect(await extractPdfText(new Uint8Array(0))).toBeNull();
    // Fonts with custom encodings give codes, not letters.
    expect(await extractPdfText(await pdf(['BT (\\001\\002 1 2) Tj ET']))).toBeNull();
    expect(await extractPdfText(await pdf([]))).toBeNull();
  });

  it('stops at a stream without its end and keeps what it read before', async () => {
    const head = await pdf(['BT (First) Tj ET']);
    const broken = new Uint8Array([...head, ...utf8('9 0 obj\n<< >>\nstream\nBT (never ended) Tj')]);
    expect(await extractPdfText(broken)).toBe('First');
  });

  it('cuts the text at the limit', async () => {
    const long = `BT (${'word '.repeat(100)}) Tj ET`;
    const text = await extractPdfText(await pdf([long, long]), 120);
    expect(text).toHaveLength(120);
    expect(text).toMatch(/^word word/);
  });

  it('gives nothing for compressed streams where the browser can not inflate', async () => {
    const bytes = await pdf([{ flate: 'BT (Compressed text) Tj ET' }]);
    vi.stubGlobal('DecompressionStream', undefined);
    expect(await extractPdfText(bytes)).toBeNull();
  });
});
