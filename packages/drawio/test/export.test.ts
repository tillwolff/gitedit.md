import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canonicalDiagramXml,
  DRAWIO_PNG_SCALE,
  diagramPages,
  drawioPngExportRequest,
  pngExportDownscaled,
  drawioSvgExportRequest,
  extractDiagramXml,
  imageExportPage,
  normalizeDiagramSave,
  parseDrawioMessage,
  pngSize,
  readPngChunks,
  readPngDiagram,
  svgRootTag,
  writePngDiagram,
} from '../src/index';

/*
 * Real `xmlpng` / `xmlsvg` exports of draw.io 31.5.3 (the version bundled when they were recorded) (border 0, scale 1, `currentPage: false`), made
 * through the embed protocol against dev:web:
 * - export-empty: no shapes; export-tiny: one 10×10 dot; export-hello: one 120×60 box (diagram.test.ts);
 * - export-wide: 20 boxes in a row (2992×62); export-tall: 30 boxes in a column (122×2992);
 * - export-large: 300 labelled boxes on 3992×2992 (about 4000×3000);
 * - export-twopage-p1/p2: a two-page diagram ("Alpha" 200×100 on page 1, "Beta" 400×60 on page 2), exported while
 *   page 2 was open, once for the first page (`currentPage: false`) and once for the open page (`currentPage: true`).
 */
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const utf8 = (b: Uint8Array) => new TextDecoder().decode(b);
const chunkTypes = (png: Uint8Array) => readPngChunks(png).map((c) => c.type);
const idat = (png: Uint8Array) => readPngChunks(png).filter((c) => c.type !== 'tEXt' && c.type !== 'zTXt' && c.type !== 'iTXt');
const vertices = (xml: string) => (xml.match(/vertex="1"/g) ?? []).length;

const SIZES = [
  { name: 'tiny', width: 12, height: 12, shapes: 1 },
  { name: 'hello', width: 122, height: 62, shapes: 1 },
  { name: 'wide', width: 2992, height: 62, shapes: 20 },
  { name: 'tall', width: 122, height: 2992, shapes: 30 },
  { name: 'large', width: 3992, height: 2992, shapes: 300 },
] as const;

describe('.drawio.png of different sizes (FR-DIO-02, D-27)', () => {
  for (const s of SIZES) {
    it(`${s.name}: ${s.width}×${s.height}, the mxfile chunk round-trips and the pixels stay as exported`, async () => {
      const png = fixture(`export-${s.name}.png`);
      // draw.io's export: scale 1 (pixels = diagram units + stroke), one tEXt mxfile chunk, no pHYs.
      expect(pngSize(png)).toEqual({ width: s.width, height: s.height });
      expect(chunkTypes(png).filter((t) => t === 'tEXt')).toHaveLength(1);
      expect(chunkTypes(png)).not.toContain('pHYs');
      const xml = (await readPngDiagram(png))!;
      expect(vertices(xml)).toBe(s.shapes);

      // A new file: the normalized XML goes into the chunk, everything else is the exported image byte for byte.
      const created = await normalizeDiagramSave({ format: 'drawio.png', path: `docs/${s.name}.drawio.png`, baseline: null, xml, image: png });
      const out = created.bytes!;
      expect(pngSize(out)).toEqual(pngSize(png));
      expect(await readPngDiagram(out)).toBe(created.xml);
      expect(await extractDiagramXml(out, 'drawio.png')).toBe(created.xml);
      expect(await canonicalDiagramXml(created.xml)).toBe(await canonicalDiagramXml(xml));
      expect(created.xml.startsWith('<mxfile host="GitEdit">\n')).toBe(true);
      expect(chunkTypes(out)).toEqual(chunkTypes(png));
      expect(idat(out).map((c) => Array.from(c.data))).toEqual(idat(png).map((c) => Array.from(c.data)));
      // Size: the image plus the URI-encoded XML, nothing else.
      expect(out.length).toBeLessThanOrEqual(
        png.length - readPngChunks(png).find((c) => c.type === 'tEXt')!.data.length + 'mxfile'.length + 1 + encodeURIComponent(created.xml).length,
      );

      // Saving the unchanged diagram again (draw.io re-exports the same XML) writes nothing.
      const again = await normalizeDiagramSave({ format: 'drawio.png', path: `docs/${s.name}.drawio.png`, baseline: out, xml, image: png });
      expect(again.bytes).toBeNull();
      expect(again.xml).toBe(created.xml);
      // Opening the saved file gives draw.io what the save stored.
      expect(await readPngDiagram(out)).toBe(again.xml);
    });
  }

  it('file sizes stay reasonable (image + XML; the 300-shape 4000×3000 diagram is under 1 MB)', () => {
    const bytes = Object.fromEntries(SIZES.map((s) => [s.name, fixture(`export-${s.name}.png`).length]));
    expect(bytes['tiny']).toBeLessThan(4_000);
    expect(bytes['hello']).toBeLessThan(8_000);
    expect(bytes['wide']).toBeLessThan(40_000);
    expect(bytes['tall']).toBeLessThan(80_000);
    expect(bytes['large']).toBeLessThan(1_000_000);
  });

  it('blank-image guard: an empty page may export as 1×1, a page with shapes may not', async () => {
    const empty = fixture('export-empty.png');
    expect(pngSize(empty)).toEqual({ width: 1, height: 1 });
    const emptyXml = (await readPngDiagram(empty))!;
    const r = await normalizeDiagramSave({ format: 'drawio.png', path: 'a.drawio.png', baseline: null, xml: emptyXml, image: empty });
    expect(await readPngDiagram(r.bytes!)).toBe(r.xml);

    // The same 1×1 image for a diagram that has shapes is draw.io failing to rasterize: refused.
    const tinyXml = (await readPngDiagram(fixture('export-tiny.png')))!;
    await expect(normalizeDiagramSave({ format: 'drawio.png', path: 'a.drawio.png', baseline: null, xml: tinyXml, image: empty })).rejects.toThrow(/blank/);
    // The smallest real shape is well above the guard.
    expect(pngSize(fixture('export-tiny.png')).width).toBeGreaterThan(1);

    // The guard looks at the page the image shows: an empty second page next to a full first page.
    const twoPages = tinyXml.replace(
      '</mxfile>',
      '<diagram id="e" name="Empty"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>',
    );
    await expect(normalizeDiagramSave({ format: 'drawio.png', path: 'a.drawio.png', baseline: null, xml: twoPages, image: empty })).rejects.toThrow(/blank/);
    const ok = await normalizeDiagramSave({ format: 'drawio.png', path: 'a.drawio.png', baseline: null, xml: twoPages, image: empty, imagePage: 1 });
    expect(ok.bytes).not.toBeNull();
  });

  it('a re-saved PNG keeps one mxfile chunk (draw.io writes it before IDAT; the rewrite replaces it in place)', async () => {
    const png = fixture('export-hello.png');
    const twice = writePngDiagram(writePngDiagram(png, '<mxfile a="1"/>'), '<mxfile a="2"/>');
    expect(chunkTypes(twice)).toEqual(chunkTypes(png));
    expect(await readPngDiagram(twice)).toBe('<mxfile a="2"/>');
  });
});

describe('multi-page diagrams: the image shows the export page, the file keeps every page (FR-DIO-07)', () => {
  it('draw.io exports the first page while page 2 is open (temporary graph); the XML holds both pages', async () => {
    const p1 = fixture('export-twopage-p1.png');
    const p2 = fixture('export-twopage-p2.png');
    expect(pngSize(p1)).toEqual({ width: 202, height: 102 }); // "Alpha", 200×100
    expect(pngSize(p2)).toEqual({ width: 402, height: 62 }); // "Beta", 400×60
    for (const png of [p1, p2]) {
      const xml = (await readPngDiagram(png))!;
      expect(diagramPages(xml).map((p) => p.name)).toEqual(['Alpha page', 'Beta page']);
    }
  });

  it('the shim gives xmlsvg the same page selection: the first page while page 2 is open', async () => {
    const p1 = utf8(fixture('export-twopage-p1.svg'));
    const p2 = utf8(fixture('export-twopage-p2.svg'));
    const shown = (svg: string) => svg.slice(svgRootTag(svg)!.end);
    expect(shown(p1)).toContain('>Alpha<');
    expect(shown(p1)).not.toContain('>Beta<');
    expect(shown(p2)).toContain('>Beta<');
    expect(svgRootTag(p1)!.attrs.get('width')!.value).toBe('202px');
    for (const svg of [p1, p2]) expect(diagramPages((await extractDiagramXml(new TextEncoder().encode(svg), 'drawio.svg'))!)).toHaveLength(2);
    // Saved through the normalizer, the file embeds both pages and shows the first one.
    const xml = (await readPngDiagram(fixture('export-twopage-p1.png')))!;
    const r = await normalizeDiagramSave({ format: 'drawio.svg', path: 'docs/two.drawio.svg', baseline: null, xml, image: p1 });
    const out = utf8(r.bytes!);
    expect(shown(out)).toContain('>Alpha<');
    expect(diagramPages(r.xml).map((p) => p.id)).toEqual(['p1', 'p2']);
  });
});

/*
 * The images of the diagram editor's writes are rendered in the hidden render instance (slow-disk audit, D-36), not
 * exported by the open editor. Real exports of the bundled draw.io 32.6.1 in Electron, recorded with
 * `scripts/compare-write-images.mjs --record` (a two-page diagram, "Alpha"
 * with a page background, "Beta" with another; the editor on page 2, at 100 %; the render instance on its own host,
 * which fitted the diagram at 90 % when it loaded it):
 * - write-editor-*: what the editor exported for a write before (`spinKey`, first page / page 2 by id + background);
 * - write-render-*: what the render instance exports for the same write (`load`, then the same request without the
 *   spinner and with `gitEditActualSize`, so our shim draws its open page at 100 %).
 */
describe('images of writes: the render instance gives the editor’s export (D-36, FR-DIO-07)', () => {
  const editorXml = async () => (await readPngDiagram(fixture('write-editor-p1.png')))!;

  // The write embeds the editor's XML (every page) in either image: the file is the same.
  const written = async (format: 'drawio.png' | 'drawio.svg', image: Uint8Array, imagePage: number) =>
    (
      await normalizeDiagramSave({
        format,
        path: `docs/two.${format}`,
        baseline: null,
        xml: await editorXml(),
        image: format === 'drawio.png' ? image : utf8(image),
        imagePage,
      })
    ).bytes;

  for (const [name, imagePage] of [
    ['p1', 0],
    ['p2', 1],
  ] as const) {
    it(`${name}.png: the same pixels, and the same file bytes once written`, async () => {
      const editor = fixture(`write-editor-${name}.png`);
      const render = fixture(`write-render-${name}.png`);
      // Every chunk but the embedded XML, byte for byte; scale 1 without pHYs (D-27).
      const pixels = (png: Uint8Array) => idat(png).map((c) => ({ type: c.type, data: c.data }));
      expect(pixels(render)).toEqual(pixels(editor));
      expect(chunkTypes(render)).not.toContain('pHYs');
      expect(await written('drawio.png', render, imagePage)).toEqual(await written('drawio.png', editor, imagePage));
    });
  }

  it('p1.svg: the same drawing, and the same file bytes once written', async () => {
    const editor = fixture('write-editor-p1.svg');
    const render = fixture('write-render-p1.svg');
    // draw.io (32.x) gives every SVG export a random `ge-svg-…` id; the normalizer writes a stable one (below).
    const shown = (svg: Uint8Array) =>
      utf8(svg)
        .replace(/ content="[^"]*"/, '')
        .replace(/ge-svg-[\w-]+/g, 'ge-svg-id');
    expect(shown(render)).toBe(shown(editor));
    const bytes = await written('drawio.svg', render, 0);
    expect(bytes).toEqual(await written('drawio.svg', editor, 0));
    expect(diagramPages((await extractDiagramXml(bytes!, 'drawio.svg'))!).map((p) => p.id)).toEqual(['p1', 'p2']);
  });
});

describe('export requests (embed protocol, FR-DIO-07)', () => {
  it('always name the page explicitly: first by default, the open page, or a page id', () => {
    expect(drawioSvgExportRequest()).toEqual({
      action: 'export',
      format: 'xmlsvg',
      border: 0,
      theme: 'light',
      embedImages: true,
      embedFonts: true,
      currentPage: false,
    });
    expect(drawioSvgExportRequest({ page: 'current', theme: 'auto', border: 4 })).toMatchObject({ currentPage: true, theme: 'auto', border: 4 });
    expect(drawioSvgExportRequest({ page: { id: 'p2' } })).toMatchObject({ pageId: 'p2', currentPage: false });
    expect(drawioPngExportRequest()).toEqual({ action: 'export', format: 'xmlpng', border: 0, scale: 1, currentPage: false });
    expect(DRAWIO_PNG_SCALE).toBe(1);
    expect(drawioPngExportRequest({ page: { id: 'p1' }, background: '#ffeeee' })).toMatchObject({ pageId: 'p1', currentPage: false, background: '#ffeeee' });
    expect(drawioPngExportRequest({ page: 'current' })).toMatchObject({ currentPage: true });
    expect(drawioPngExportRequest({ page: 'current' })).not.toHaveProperty('pageId');
    // The first version's `pageId` option still works.
    expect(drawioPngExportRequest({ pageId: 'x' })).toMatchObject({ pageId: 'x', currentPage: false });
  });

  it('never ask for draw.io’s spinner, which drops an export while another spinner shows (slow-disk audit, D-36)', () => {
    // Regression: draw.io runs an export with `spin` / `spinKey` only when it can show its spinner; during a file drop
    // or an image resample it dropped the request without an answer, and the client's one request slot waited 30 s.
    for (const request of [
      drawioSvgExportRequest(),
      drawioSvgExportRequest({ page: 'current', actualSize: true }),
      drawioPngExportRequest(),
      drawioPngExportRequest({ page: { id: 'p2' }, background: '#fff', actualSize: true }),
    ]) {
      expect(request).not.toHaveProperty('spin');
      expect(request).not.toHaveProperty('spinKey');
    }
  });

  it('ask for the open page at 100 % only when told to (the render instance, D-36)', () => {
    expect(drawioSvgExportRequest()).not.toHaveProperty('gitEditActualSize');
    expect(drawioPngExportRequest()).not.toHaveProperty('gitEditActualSize');
    expect(drawioSvgExportRequest({ actualSize: true })).toMatchObject({ gitEditActualSize: true, currentPage: false });
    expect(drawioPngExportRequest({ actualSize: true })).toMatchObject({ gitEditActualSize: true, currentPage: false, scale: 1 });
  });

  it('ask for a transparent image without any background (FR-DIO-09)', () => {
    // xmlsvg draws the open page's background unless the message names one: `none` draws none.
    expect(drawioSvgExportRequest({ transparent: true })).toMatchObject({ background: 'none' });
    expect(drawioSvgExportRequest()).not.toHaveProperty('background');
    // xmlpng fills the canvas with `background` even when `transparent` is set, so a page's own colour is left out.
    const png = drawioPngExportRequest({ page: { id: 'p2' }, background: '#ffeeee', transparent: true });
    expect(png).toMatchObject({ transparent: true, pageId: 'p2' });
    expect(png).not.toHaveProperty('background');
    expect(drawioPngExportRequest()).not.toHaveProperty('transparent');
  });

  it('export replies carry the scale draw.io drew a PNG at (B6)', () => {
    expect(parseDrawioMessage('{"event":"export","format":"xmlpng","data":"d","xml":"x","message":{"gitEditId":"ge-3","scale":0.71}}')).toMatchObject({
      message: { gitEditId: 'ge-3', scale: 0.71 },
    });
    expect(parseDrawioMessage('{"event":"export","format":"xmlpng","data":"d","xml":"x","message":{"gitEditId":"ge-3","scale":"big"}}')).toMatchObject({
      message: { gitEditId: 'ge-3' },
    });
  });

  it('pngExportDownscaled: a lower scale than asked, or an image as long as the canvas side limit (B6)', () => {
    const png = (w: number, h: number) => {
      const b = new Uint8Array(33);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
      new DataView(b.buffer).setUint32(16, w);
      new DataView(b.buffer).setUint32(20, h);
      return b;
    };
    expect(pngExportDownscaled(png(4000, 3000), { asked: 1, used: 1 })).toBe(false);
    expect(pngExportDownscaled(png(4000, 3000), { asked: 1 })).toBe(false);
    expect(pngExportDownscaled(png(8191, 8191), { asked: 1, used: 0.99 })).toBe(true);
    expect(pngExportDownscaled(png(16384, 2000), { asked: 1 })).toBe(true);
    expect(pngExportDownscaled(png(9000, 2000), { asked: 1, maxSide: 8192 })).toBe(true);
    expect(pngExportDownscaled(new Uint8Array([1, 2, 3]), { asked: 1 })).toBe(false);
  });

  it('change events (autosave) carry the page that was open', () => {
    expect(parseDrawioMessage('{"event":"autosave","xml":"<mxfile/>","currentPage":2}')).toEqual({ event: 'autosave', xml: '<mxfile/>', currentPage: 2 });
    expect(parseDrawioMessage('{"event":"autosave","xml":"<mxfile/>","currentPage":"x"}')).toEqual({ event: 'autosave', xml: '<mxfile/>' });
  });

  it('export replies carry the page that was open', () => {
    expect(parseDrawioMessage('{"event":"export","format":"xmlpng","data":"d","xml":"x","currentPage":1,"message":{"gitEditId":"ge-2"}}')).toEqual({
      event: 'export',
      format: 'xmlpng',
      data: 'd',
      xml: 'x',
      message: { gitEditId: 'ge-2' },
      currentPage: 1,
    });
    expect(parseDrawioMessage('{"event":"export","format":"xml","xml":"x","currentPage":-1}')).toEqual({ event: 'export', format: 'xml', xml: 'x' });
  });

  it('imageExportPage resolves the setting against the diagram', () => {
    const xml =
      '<mxfile><diagram id="a" name="One"><mxGraphModel background="#ffffff"><root/></mxGraphModel></diagram><diagram id="b" name="Two"><mxGraphModel background="#ffeeee"><root/></mxGraphModel></diagram></mxfile>';
    expect(diagramPages(xml)).toEqual([
      { id: 'a', name: 'One', background: '#ffffff' },
      { id: 'b', name: 'Two', background: '#ffeeee' },
    ]);
    expect(imageExportPage(xml, 0)).toEqual({ page: 'first', index: 0, background: '#ffffff' });
    expect(imageExportPage(xml, 1)).toEqual({ page: { id: 'b' }, index: 1, background: '#ffeeee' });
    expect(imageExportPage(xml, 7)).toEqual({ page: 'first', index: 0, background: '#ffffff' });
    expect(imageExportPage(xml, 'current')).toEqual({ page: 'current', index: null, background: null });
    expect(diagramPages('<mxGraphModel background="none"><root/></mxGraphModel>')).toEqual([{ id: null, name: null, background: null }]);
    // A compressed page has no readable background.
    expect(diagramPages('<mxfile><diagram id="c" name="Z">7ZRNb4MwDIZ/</diagram></mxfile>')).toEqual([{ id: 'c', name: 'Z', background: null }]);
  });
});
