import { describe, expect, it } from 'vitest';
import { leakedArguments, repairDiagramXml } from '../src';

/** The XML repair, ported from drawio-mcp's `shared/repair-xml.js` (D-43), against the cases of its own tests. */
const CELLS =
  '<mxCell id="a" value="A" style="rounded=1;html=1;" vertex="1" parent="1"><mxGeometry x="40" y="40" width="140" height="60" as="geometry"/></mxCell>';
const MODEL = `<mxGraphModel adaptiveColors="auto"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${CELLS}</root></mxGraphModel>`;

describe("repairDiagramXml (drawio-mcp's repair, D-43)", () => {
  it('returns a well-formed diagram byte for byte', () => {
    for (const xml of [
      MODEL,
      `<?xml version="1.0" encoding="UTF-8"?>\n${MODEL}\n`,
      `<mxfile><diagram id="p1" name="A">${MODEL}</diagram><diagram id="p2" name="B">${MODEL}</diagram></mxfile>`,
      MODEL.replace('value="A"', 'value="&lt;b&gt;A&lt;/b&gt;&amp;B&#xa;&quot;C&quot;"'),
    ])
      expect(repairDiagramXml(xml)).toEqual({ xml, repairs: [], trailing: '' });
  });

  it('drops text around the diagram and returns what followed it', () => {
    const tail = '</content>\n<parameter name="postLayout">elk';
    expect(repairDiagramXml(MODEL + tail)).toEqual({ xml: MODEL, repairs: ['text around the diagram removed'], trailing: tail });
    expect(repairDiagramXml(`${MODEL}</mxGraphModel>`).xml).toBe(MODEL);
    expect(repairDiagramXml(`\`\`\`xml\n${MODEL}\n\`\`\``).xml).toBe(MODEL);
    expect(repairDiagramXml(`Here is the diagram: ${MODEL} Hope it helps.`).xml).toBe(MODEL);
    const file = `<mxfile><diagram>${MODEL}</diagram><diagram>${MODEL}</diagram></mxfile>`;
    expect(repairDiagramXml(`${file}</content>`).xml).toBe(file);
  });

  it('escapes < and stray & in attribute values and keeps entities', () => {
    const r = repairDiagramXml(MODEL.replace('value="A"', 'value="<b>R&D</b><br>A&nbsp;B &amp; &#xa; &#169;"'));
    expect(r.xml).toContain('value="&lt;b>R&amp;D&lt;/b>&lt;br>A&amp;nbsp;B &amp; &#xa; &#169;"');
    expect(r.repairs).toEqual(['attribute values escaped']);
  });

  it('keeps quoted attributes of an unescaped HTML label in the value', () => {
    const r = repairDiagramXml(MODEL.replace('value="A"', 'value="Rollback<br><font style="font-size:11px">restore</font>"'));
    expect(r.xml).toContain('value="Rollback&lt;br>&lt;font style=&quot;font-size:11px&quot;>restore&lt;/font>" style="rounded=1;html=1;"');
    expect(r.repairs).toEqual(['attribute values escaped']);
  });

  it('keeps the quotes of an HTML tag of any length in the value (an embedded image)', () => {
    const src = `data:image/png;base64,${'A'.repeat(5000)}`;
    const r = repairDiagramXml(MODEL.replace('value="A"', `value="Logo<br><img src="${src}" width="32">"`));
    expect(r.xml).toContain(`value="Logo&lt;br>&lt;img src=&quot;${src}&quot; width=&quot;32&quot;>" style="rounded=1;html=1;"`);
    expect(r.repairs).toEqual(['attribute values escaped']);
  });

  it('re-parents a layer that is its own parent, and only a layer', () => {
    expect(repairDiagramXml(MODEL.replace('<mxCell id="1" parent="0"/>', '<mxCell id="1" parent="1"/>'))).toEqual({
      xml: MODEL,
      repairs: ['layer re-parented to the root'],
      trailing: '',
    });
    const vertex = MODEL.replace('vertex="1" parent="1"', 'vertex="1" parent="a"');
    expect(repairDiagramXml(vertex).xml).toBe(vertex);
  });

  it('fixes a layer whose own parent comes before an attribute it escapes', () => {
    const r = repairDiagramXml(
      MODEL.replace('<mxCell id="1" parent="0"/>', '<mxCell id="1" parent="1" value="R&D"/>').replace('<mxCell id="0"/>', '<mxCell id="root"/>'),
    );
    expect(r.xml).toContain('<mxCell id="1" parent="root" value="R&amp;D"/>');
  });

  it('escapes a < that starts no HTML tag, as text of the value (a<b?, n<p)', () => {
    for (const label of ['a<b?', 'n<p', 'if x<b then', 'x<i', 'a<b ? yes -> no']) {
      const r = repairDiagramXml(MODEL.replace('value="A"', `value="${label}"`));
      expect(r.xml).toBe(MODEL.replace('value="A"', `value="${label.replace(/</g, '&lt;')}"`));
      expect(r.repairs).toEqual(['attribute values escaped']);
    }
    // Such a value next to an unescaped HTML label with quoted attributes: both are repaired.
    const both = repairDiagramXml(
      MODEL.replace('value="A"', 'value="a<b?"').replace(
        '</root>',
        `${CELLS.replace('id="a"', 'id="z"').replace('value="A"', 'value="Rollback<br><font style="font-size:11px">restore</font>"')}</root>`,
      ),
    );
    expect(both.xml).toContain('value="a&lt;b?"');
    expect(both.xml).toContain('value="Rollback&lt;br>&lt;font style=&quot;font-size:11px&quot;>restore&lt;/font>"');
    // The value ends at its own quote: a `>` in the next attribute does not swallow it.
    expect(repairDiagramXml(MODEL.replace('value="A"', 'value="if a<b" tooltip="A -> B"')).xml).toContain('value="if a&lt;b" tooltip="A -> B"');
    const layer = repairDiagramXml(MODEL.replace('value="A"', 'value="a<b?"').replace('<mxCell id="1" parent="0"/>', '<mxCell id="1" parent="1"/>'));
    expect(layer.repairs).toEqual(['layer re-parented to the root', 'attribute values escaped']);
  });

  it("re-parents a layer to its own page's root in an mxfile", () => {
    const page = (id: string, root: string, layer: string) =>
      `<diagram id="${id}"><mxGraphModel><root><mxCell id="${root}"/><mxCell id="1" parent="${layer}"/>${CELLS}</root></mxGraphModel></diagram>`;
    const r = repairDiagramXml(`<mxfile>${page('P1', 'root', 'root')}${page('P2', '0', '1')}</mxfile>`);
    expect(r.xml).toBe(`<mxfile>${page('P1', 'root', 'root')}${page('P2', '0', '0')}</mxfile>`);
    expect(r.repairs).toEqual(['layer re-parented to the root']);
    const both = repairDiagramXml(`<mxfile>${page('P1', 'r1', '1')}${page('P2', 'r2', '1')}</mxfile>`);
    expect(both.xml).toBe(`<mxfile>${page('P1', 'r1', 'r1')}${page('P2', 'r2', 'r2')}</mxfile>`);
  });

  it('leaves markup too broken to scan as it was', () => {
    for (const xml of [
      MODEL.replace('value="A"', 'value="say "hi""'),
      MODEL.replace('value="A"', 'value="A'),
      MODEL.replace('</root>', 'a < b</root>'),
      'not a diagram',
      '',
    ])
      expect(repairDiagramXml(xml).xml).toBe(xml);
  });

  it('recovers leaked layout arguments, only known names and values', () => {
    const allowed = { postLayout: ['elk'], direction: ['vertical', 'horizontal'], routing: ['libavoid'] };
    expect(leakedArguments('</content>\n<parameter name="postLayout">elk', allowed)).toEqual({ postLayout: 'elk' });
    expect(leakedArguments('</content>\n<parameter name="routing">libavoid\n<parameter name="direction">horizontal', allowed)).toEqual({
      routing: 'libavoid',
      direction: 'horizontal',
    });
    expect(leakedArguments('</content>\n<parameter name="postLayout">none', allowed)).toEqual({});
    expect(leakedArguments('</content>\n<parameter name="lightbox">true', allowed)).toEqual({});
    expect(leakedArguments('', allowed)).toEqual({});
  });
});
