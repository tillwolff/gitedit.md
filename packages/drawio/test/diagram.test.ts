import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canonicalDiagramXml,
  compressDiagram,
  decompressDiagram,
  diagramImagePageId,
  diagramFormatOf,
  extractDiagramXml,
  isPng,
  normalizeDiagramSave,
  pngSize,
  readPngChunks,
  readPngDiagram,
  svgRootTag,
  writePngDiagram,
} from '../src/index';

// Real exports of draw.io 31.5.3 (one rounded "Hello" box): `xmlsvg`, `xmlpng` and `xml` of the same diagram.
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const text = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const SVG = fixture('export-hello.svg');
const PNG = fixture('export-hello.png');
const XML = text('export-hello.xml');
const utf8 = (b: Uint8Array) => new TextDecoder().decode(b);

describe('diagramFormatOf (REQUIREMENTS §8)', () => {
  it('knows the three formats by compound extension, case-insensitively', () => {
    expect(diagramFormatOf('docs/a.drawio')).toBe('drawio');
    expect(diagramFormatOf('docs/a.drawio.svg')).toBe('drawio.svg');
    expect(diagramFormatOf('docs/A.DRAWIO.PNG')).toBe('drawio.png');
    expect(diagramFormatOf('docs/a.svg')).toBeNull();
    expect(diagramFormatOf('docs/drawio.md')).toBeNull();
  });
});

describe('extractDiagramXml (FR-DIO-01)', () => {
  it('reads the content attribute of a .drawio.svg (compressed page) and the mxfile chunk of a .drawio.png', async () => {
    const fromSvg = await extractDiagramXml(SVG, 'drawio.svg');
    const fromPng = await extractDiagramXml(PNG, 'drawio.png');
    expect(fromSvg).toMatch(/^<mxfile host="127\.0\.0\.1"><diagram id="p1" name="Page-1">[A-Za-z0-9+/=]+<\/diagram><\/mxfile>$/);
    expect(fromPng).toContain('value="Hello"');
    // The same diagram, whatever the encoding (compressed vs pretty, dx/dy, host).
    expect(await canonicalDiagramXml(fromSvg!)).toBe(await canonicalDiagramXml(XML));
    expect(await canonicalDiagramXml(fromPng!)).toBe(await canonicalDiagramXml(XML));
  });

  it('returns null for an image without a diagram and a blank diagram for an empty file', async () => {
    expect(await extractDiagramXml(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'drawio.svg')).toBeNull();
    expect(await extractDiagramXml(new Uint8Array(), 'drawio.svg')).toContain('<mxfile');
  });

  it('round-trips draw.io page compression', async () => {
    const xml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0" value="ä &amp; €"/></root></mxGraphModel>';
    expect(await decompressDiagram(await compressDiagram(xml))).toBe(xml);
  });
});

describe('svgRootTag', () => {
  it('reads the root tag attributes in either quotes with their raw offsets, and long runs parse in linear time (CodeQL js/polynomial-redos)', () => {
    const svg = `<?xml version="1.0"?>\n<svg a = "1"\n\tb='2 "x"'c:d="3" />rest`;
    const root = svgRootTag(svg)!;
    expect([...root.attrs].map(([k, v]) => [k, v.value, svg.slice(v.start, v.end)])).toEqual([
      ['a', '1', '1'],
      ['b', '2 "x"', '2 "x"'],
      ['c:d', '3', '3'],
    ]);
    expect(svg.slice(root.start, root.end)).toBe(`<svg a = "1"\n\tb='2 "x"'c:d="3" />`);
    expect(svgRootTag('<svg a="1" b>')).toBeNull();
    const tabs = '\t'.repeat(200_000);
    const colons = ':'.repeat(200_000);
    for (const bad of [`<svg${tabs}`, `<svg ${colons}`, `<svg ${colons}=`, `<svg a=${tabs}`]) expect(svgRootTag(bad)).toBeNull();
    expect(svgRootTag(`<svg${tabs}a="1"${tabs}>`)!.attrs.get('a')!.value).toBe('1');
  });
});

describe('canonicalDiagramXml (dirty tracking)', () => {
  it('ignores volatile attributes, attribute order and formatting', async () => {
    const a =
      '<mxfile host="a" modified="1" agent="x"><diagram id="p" name="P"><mxGraphModel dx="1" dy="2" grid="1"><root><mxCell id="0"/></root></mxGraphModel></diagram></mxfile>';
    const b =
      '<mxfile host="b" etag="z">\n  <diagram name="P" id="p">\n    <mxGraphModel grid="1" dx="9">\n      <root>\n        <mxCell id="0" />\n      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>';
    expect(await canonicalDiagramXml(a)).toBe(await canonicalDiagramXml(b));
    expect(await canonicalDiagramXml(a)).not.toBe(await canonicalDiagramXml(a.replace('grid="1"', 'grid="0"')));
  });

  it('treats geometry written with its default zeros like draw.io’s copy without them (undo to the saved file)', async () => {
    const cell = (geometry: string) =>
      `<mxfile><diagram id="p"><mxGraphModel><root><mxCell id="0"/><mxCell id="a" vertex="1" parent="0">${geometry}</mxCell></root></mxGraphModel></diagram></mxfile>`;
    const written = cell('<mxGeometry x="220" y="0" width="120" height="48" as="geometry"><mxPoint x="0" y="0" as="offset"/></mxGeometry>');
    const drawio = cell('<mxGeometry x="220" width="120" height="48" as="geometry"><mxPoint as="offset"/></mxGeometry>');
    expect(await canonicalDiagramXml(written)).toBe(await canonicalDiagramXml(drawio));
    expect(await canonicalDiagramXml(written)).not.toBe(await canonicalDiagramXml(written.replace('y="0" width', 'y="10" width')));
  });
});

describe('normalizeDiagramSave (DrawioNormalizer, FR-DIO-02)', () => {
  const svgText = utf8(SVG);

  it('writes nothing when the diagram did not change', async () => {
    const r = await normalizeDiagramSave({ format: 'drawio.svg', path: 'docs/a.drawio.svg', baseline: SVG, xml: XML, image: svgText });
    expect(r.bytes).toBeNull();
  });

  it('new .drawio.svg: uncompressed pretty content, host GitEdit, stable id, still a valid SVG', async () => {
    const r = await normalizeDiagramSave({ format: 'drawio.svg', path: 'docs/a.drawio.svg', baseline: null, xml: XML, image: svgText });
    const out = utf8(r.bytes!);
    const root = svgRootTag(out)!;
    expect(root.attrs.get('id')!.value).toMatch(/^ge-svg-[0-9a-f]{8}$/);
    expect(out).not.toContain('ZCGclc54Q0q8GLUIo7gF');
    expect(out.split(root.attrs.get('id')!.value).length).toBe(3); // the attribute and the adaptive-colour rule
    const content = root.attrs.get('content')!.value;
    expect(content).toContain('&lt;mxfile host=&quot;GitEdit&quot;&gt;&#10;');
    expect(content).not.toMatch(/dx=|dy=/);
    expect(r.xml).toMatch(/^<mxfile host="GitEdit">\n {2}<diagram id="p1" name="Page-1">\n {4}<mxGraphModel grid="0"/);
    expect(await extractDiagramXml(r.bytes!, 'drawio.svg')).toBe(r.xml);
    // Saving the same diagram again is a no-op, and the output is deterministic.
    expect((await normalizeDiagramSave({ format: 'drawio.svg', path: 'docs/a.drawio.svg', baseline: r.bytes, xml: XML, image: svgText })).bytes).toBeNull();
    const again = await normalizeDiagramSave({ format: 'drawio.svg', path: 'docs/a.drawio.svg', baseline: null, xml: XML, image: svgText });
    expect(utf8(again.bytes!)).toBe(out);
  });

  it('an edit keeps the baseline host, id and prolog; only the change differs', async () => {
    const first = await normalizeDiagramSave({ format: 'drawio.svg', path: 'docs/a.drawio.svg', baseline: null, xml: XML, image: svgText });
    const baseline = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>\n${utf8(first.bytes!)}\n`);
    const edited = XML.replace('value="Hello"', 'value="World"').replace('host="127.0.0.1"', 'host="elsewhere" agent="Mozilla"');
    const r = await normalizeDiagramSave({ format: 'drawio.svg', path: 'docs/other-name.drawio.svg', baseline, xml: edited, image: svgText });
    const out = utf8(r.bytes!);
    expect(out.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg')).toBe(true);
    expect(out.endsWith('\n')).toBe(true);
    expect(svgRootTag(out)!.attrs.get('id')!.value).toBe(svgRootTag(utf8(first.bytes!))!.attrs.get('id')!.value);
    expect(r.xml).toContain('<mxfile host="GitEdit">');
    expect(r.xml).not.toContain('agent=');
    expect(r.xml).toContain('value="World"');
  });

  it('splices unchanged pages back verbatim (a compressed page stays compressed)', async () => {
    const compressedPage = (await extractDiagramXml(SVG, 'drawio.svg'))!.match(/<diagram[\s\S]*<\/diagram>/)![0];
    const baselineXml = `<mxfile host="Electron" agent="x" version="24">\n  ${compressedPage}\n  <diagram id="p2" name="Two">\n    <mxGraphModel dx="5" dy="6">\n      <root>\n        <mxCell id="0" />\n      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>\n`;
    const page1 = XML.match(/<diagram[\s\S]*<\/diagram>/)![0];
    const edited = `<mxfile host="127.0.0.1">${page1}<diagram id="p2" name="Two"><mxGraphModel dx="100" dy="100"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>`;
    const r = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: new TextEncoder().encode(baselineXml), xml: edited });
    const out = utf8(r.bytes!);
    expect(out).toContain(`  ${compressedPage}\n`);
    expect(out).toContain('<mxfile host="Electron" agent="x" version="24">');
    expect(out).toContain('<mxGraphModel dx="5" dy="6">');
    expect(out).toContain('<mxCell id="1" parent="0" />');
    expect(out.endsWith('</mxfile>\n')).toBe(true);
  });

  it('keeps a compressed file compressed: changed and new pages are compressed again (B5, Q-37)', async () => {
    const model = (value: string) =>
      `<mxGraphModel dx="5" dy="6" grid="1"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="${value}" vertex="1" parent="1"><mxGeometry x="10" y="20" width="80" height="40" as="geometry"/></mxCell></root></mxGraphModel>`;
    const baselineXml = `<mxfile host="Electron" agent="x" version="24" compressed="true"><diagram id="p1" name="One">${await compressDiagram(model('A'))}</diagram><diagram id="p2" name="Two">${await compressDiagram(model('B'))}</diagram></mxfile>`;
    const page2 = baselineXml.match(/<diagram id="p2"[\s\S]*?<\/diagram>/)![0];
    // What draw.io's editor hands back: every page uncompressed, page 1 edited, a new page 3.
    const edited = `<mxfile host="127.0.0.1" compressed="false"><diagram id="p1" name="One">${model('A2').replace(' dx="5" dy="6"', ' dx="100" dy="100"')}</diagram><diagram id="p2" name="Two">${model('B')}</diagram><diagram id="p3" name="Three">${model('C')}</diagram></mxfile>`;
    const r = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: new TextEncoder().encode(baselineXml), xml: edited });
    const out = utf8(r.bytes!);
    expect(out).toContain('<mxfile host="Electron" agent="x" version="24" compressed="true">');
    expect(out).toContain(page2); // unchanged: byte for byte
    expect(out).not.toContain('<mxGraphModel');
    const pages = [...out.matchAll(/<diagram id="(p\d)" name="\w+">([A-Za-z0-9+/=]+)<\/diagram>/g)];
    expect(pages.map((m) => m[1])).toEqual(['p1', 'p2', 'p3']);
    expect(await decompressDiagram(pages[0]![2]!)).toContain('value="A2"');
    // The viewport attributes keep the baseline's values, as for uncompressed pages.
    expect(await decompressDiagram(pages[0]![2]!)).toContain('dx="5" dy="6"');
    expect(await decompressDiagram(pages[2]![2]!)).toContain('value="C"');
    expect(await canonicalDiagramXml(r.xml)).toBe(await canonicalDiagramXml(edited));
    // Writing the same diagram again is a no-op.
    expect((await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: r.bytes, xml: edited })).bytes).toBeNull();
  });

  it('writes the changed page of a mixed file the way it was, and drops compressed="true" once a page is uncompressed', async () => {
    const model = (value: string) => `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0" value="${value}"/></root></mxGraphModel>`;
    const baselineXml = `<mxfile compressed="true"><diagram id="p1" name="One">${await compressDiagram(model('A'))}</diagram><diagram id="p2" name="Two">${model('B')}</diagram></mxfile>`;
    const edited = `<mxfile><diagram id="p1" name="One">${model('A2')}</diagram><diagram id="p2" name="Two">${model('B2')}</diagram><diagram id="p3" name="Three">${model('C')}</diagram></mxfile>`;
    const r = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: new TextEncoder().encode(baselineXml), xml: edited });
    const out = utf8(r.bytes!);
    expect(out).toMatch(/<diagram id="p1" name="One">[A-Za-z0-9+/=]+<\/diagram>/);
    expect(out).toContain('value="B2"');
    expect(out).toContain('value="C"'); // a new page of a file that is not all compressed stays readable
    expect(out).not.toContain('compressed=');
  });

  it('keeps the image page chosen for the file, which draw.io leaves out; choosing another one is a change (F22)', async () => {
    const two = (a: string) =>
      `<mxfile host="x"><diagram id="p1" name="One"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0" value="${a}"/></root></mxGraphModel></diagram><diagram id="p2" name="Two"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram></mxfile>`;
    const enc = (x: string) => new TextEncoder().encode(x);
    // Chosen: stored on the mxfile element.
    const chosen = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: enc(two('A')), xml: two('A'), imagePageId: 'p2' });
    expect(utf8(chosen.bytes!)).toContain('<mxfile host="x" gitedit-image-page="p2">');
    expect(diagramImagePageId(chosen.xml)).toBe('p2');
    // draw.io's next save has no such attribute: kept; the same choice again writes nothing.
    expect((await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: chosen.bytes, xml: two('A') })).bytes).toBeNull();
    expect((await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: chosen.bytes, xml: two('A'), imagePageId: 'p2' })).bytes).toBeNull();
    const edit = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: chosen.bytes, xml: two('B') });
    expect(utf8(edit.bytes!)).toContain('gitedit-image-page="p2"');
    // Removed with null; a page that no longer exists drops it.
    const removed = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: chosen.bytes, xml: two('A'), imagePageId: null });
    expect(utf8(removed.bytes!)).not.toContain('gitedit-image-page');
    const onePage = two('A').replace(/<diagram id="p2"[\s\S]*?<\/diagram>/, '');
    const gone = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: chosen.bytes, xml: onePage });
    expect(utf8(gone.bytes!)).not.toContain('gitedit-image-page');
    expect(diagramImagePageId(two('A').replace('<mxfile host="x">', '<mxfile gitedit-image-page="p9">'))).toBeNull();
    expect(diagramImagePageId('not xml')).toBeNull();
  });

  it('.drawio keeps CRLF line endings and the BOM of the baseline', async () => {
    const base = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(
        '<mxfile host="x">\r\n  <diagram id="a" name="A">\r\n    <mxGraphModel>\r\n      <root />\r\n    </mxGraphModel>\r\n  </diagram>\r\n</mxfile>\r\n',
      ),
    ]);
    const r = await normalizeDiagramSave({
      format: 'drawio',
      path: 'a.drawio',
      baseline: base,
      xml: '<mxfile><diagram id="a" name="B"><mxGraphModel><root/></mxGraphModel></diagram></mxfile>',
    });
    const out = r.bytes!;
    expect(Array.from(out.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const s = utf8(out.slice(3));
    expect(s).toContain('name="B"');
    expect(s.replace(/\r\n/g, '')).not.toContain('\n');
    expect(s.endsWith('</mxfile>\r\n')).toBe(true);
  });

  describe('a CRLF .drawio (a Windows checkout with core.autocrlf=true)', () => {
    /** A page as draw.io desktop writes it (uncompressed, pretty). */
    const page = (id: string, name: string, cells = '') =>
      `  <diagram id="${id}" name="${name}">\n    <mxGraphModel>\n      <root>\n        <mxCell id="0" />\n        <mxCell id="1" parent="0" />\n${cells}      </root>\n    </mxGraphModel>\n  </diagram>\n`;
    const box =
      '        <mxCell id="x" value="keep" vertex="1" parent="1">\n          <mxGeometry x="10" y="10" width="80" height="40" as="geometry" />\n        </mxCell>\n';
    const file = (...pages: string[]) => `<mxfile host="Electron">\n${pages.join('')}</mxfile>\n`;
    const crlf = (s: string) => s.replace(/\n/g, '\r\n');
    const pageB = (s: string) => s.slice(s.indexOf('  <diagram id="b"'), s.indexOf('</diagram>', s.indexOf('<diagram id="b"')) + '</diagram>\r\n'.length);

    it('keeps an unchanged page byte for byte when another page changes, write after write', async () => {
      // Regression: the page spliced back verbatim kept its CRLF, which the CRLF conversion turned into CR CR LF (one
      // more CR on every line at every write), so git showed the whole file as changed.
      const lf = file(page('a', 'A'), page('b', 'B', box));
      const base = crlf(lf);
      const r1 = await normalizeDiagramSave({
        format: 'drawio',
        path: 'a.drawio',
        baseline: new TextEncoder().encode(base),
        xml: lf.replace('name="A"', 'name="A2"'),
      });
      const r2 = await normalizeDiagramSave({ format: 'drawio', path: 'a.drawio', baseline: r1.bytes!, xml: lf.replace('name="A"', 'name="A3"') });
      for (const r of [r1, r2]) {
        const out = utf8(r.bytes!);
        expect(out).not.toContain('\r\r');
        expect(out.replace(/\r\n/g, '')).not.toContain('\n');
        expect(pageB(out)).toBe(pageB(base));
        expect(r.xml).not.toContain('\r');
      }
      expect(utf8(r2.bytes!)).toBe(base.replace('name="A"', 'name="A3"'));
    });

    it('keeps the first page byte for byte when a page is added', async () => {
      const base = crlf(file(page('a', 'A', box)));
      const r = await normalizeDiagramSave({
        format: 'drawio',
        path: 'a.drawio',
        baseline: new TextEncoder().encode(base),
        xml: file(page('a', 'A', box), page('n', 'Page-2')),
      });
      const out = utf8(r.bytes!);
      expect(out).not.toContain('\r\r');
      expect(out).toBe(crlf(file(page('a', 'A', box), page('n', 'Page-2'))));
    });
  });

  it('.drawio.png: rewrites the mxfile chunk with the normalized XML and rejects a blank export', async () => {
    const r = await normalizeDiagramSave({ format: 'drawio.png', path: 'a.drawio.png', baseline: null, xml: XML, image: PNG });
    expect(isPng(r.bytes!)).toBe(true);
    expect(pngSize(r.bytes!)).toEqual(pngSize(PNG));
    expect(await readPngDiagram(r.bytes!)).toBe(r.xml);
    expect(readPngChunks(r.bytes!).filter((c) => c.type === 'tEXt')).toHaveLength(1);
    const blank = writePngDiagram(onePixelPng(), '<mxfile/>');
    await expect(normalizeDiagramSave({ format: 'drawio.png', path: 'a.drawio.png', baseline: null, xml: XML, image: blank })).rejects.toThrow(/blank/);
  });
});

/** A 1×1 PNG (what draw.io returns when it cannot rasterize). */
function onePixelPng(): Uint8Array {
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
