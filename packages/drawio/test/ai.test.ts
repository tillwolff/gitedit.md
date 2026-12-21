import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyCellOperations,
  checkModelXml,
  compressDiagram,
  diagramModelPages,
  diffModelCells,
  leakedArguments,
  modelCellIndex,
  modelCells,
  modelPagesFromInput,
  pageForTarget,
  repairDiagramXml,
  replaceDiagramPage,
} from '../src';

const MODEL =
  '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="API" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="10" y="10" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="DB" vertex="1" parent="1"><mxGeometry x="200" y="10" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="e" edge="1" source="a" target="b" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell>' +
  '</root></mxGraphModel>';

describe('diagram XML for AI (FR-AI-26)', () => {
  it('reads pages, compressed ones included, and replaces one page verbatim', async () => {
    const compressed = await compressDiagram(MODEL);
    const file = `<mxfile><diagram id="p1" name="Overview">${MODEL}</diagram><diagram id="p2" name="Detail">${compressed}</diagram></mxfile>`;
    const pages = await diagramModelPages(file);
    expect(pages.map((p) => p.name)).toEqual(['Overview', 'Detail']);
    expect(pages[1]!.xml).toContain('id="e"');
    const replaced = replaceDiagramPage(file, 'p1', '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>');
    expect(replaced).toContain('<diagram id="p2" name="Detail">' + compressed);
    expect((await diagramModelPages(replaced))[0]!.xml).not.toContain('id="a"');
    expect(pageForTarget((await modelPagesFromInput(file)).pages, { id: 'p2', name: 'Detail' }).xml).toContain('value="DB"');
  });

  it('applies operations and removes connected edges with a deleted cell', () => {
    const out = applyCellOperations(MODEL, [
      {
        op: 'update',
        id: 'a',
        cell: '<mxCell value="Gateway" vertex="1" parent="1"><mxGeometry x="10" y="10" width="120" height="60" as="geometry"/></mxCell>',
      },
      { op: 'delete', id: 'b' },
      { op: 'add', id: 'c', cell: '<mxCell value="Cache" vertex="1" parent="1"><mxGeometry x="10" y="100" width="80" height="40" as="geometry"/></mxCell>' },
    ]);
    expect(modelCells(out).map((c) => `${c.id}:${c.label}`)).toEqual(['0:', '1:', 'a:Gateway', 'c:Cache']);
    expect(() => applyCellOperations(MODEL, [{ op: 'add', id: 'a', cell: '<mxCell/>' }])).toThrow(/exists already/);
  });

  it('reads label text with one pass of entity decoding (CodeQL js/double-escaping, js/incomplete-multi-character-sanitization)', () => {
    const esc = (v: string) => v.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const labels = [
      '<b>API</b><br>gateway&nbsp;&amp; cache',
      'a &amp;lt;script&amp;gt; b',
      '<scr<b>ipt>x</b>',
      'x <br/> y <i z',
      '1 &lt; 2 &amp;&amp; 3 &gt; 2',
    ];
    const cells = labels.map((label, i) => `<mxCell id="c${i}" value="${esc(label)}" vertex="1" parent="1"/>`).join('');
    const model = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel>`;
    expect(
      modelCells(model)
        .slice(2)
        .map((c) => c.label),
    ).toEqual(['API gateway & cache', 'a &lt;script&gt; b', 'ipt>x', 'x y <i z', '1 < 2 && 3 > 2']);
  });

  it('repairs common mistakes', () => {
    const r = repairDiagramXml(
      'Here you go:\n```xml\n<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="1"/><mxCell id="x" value="a < b & c" vertex="1" parent="1"><mxGeometry width="1" height="1" as="geometry"/></mxCell></root></mxGraphModel>\n```',
    );
    expect(r.repairs).toEqual(['text around the diagram removed', 'layer re-parented to the root', 'attribute values escaped']);
    expect(r.trailing).toBe('\n```');
    expect(checkModelXml(r.xml).cells).toBe(3);
  });

  it('counts a cell as changed only when it means something else, not when draw.io wrote it differently', () => {
    const redrawn = MODEL.replace(
      '<mxCell id="a" value="API" style="rounded=1;" vertex="1" parent="1">',
      '<mxCell parent="1" vertex="1" style="rounded=1;" value="API" id="a">',
    ).replace(
      '<mxGeometry x="10" y="10" width="120" height="60" as="geometry"/>',
      '<mxGeometry x="10" y="10" width="120" height="60" relative="0" as="geometry"/>',
    );
    expect(diffModelCells(MODEL, redrawn)).toEqual({ changed: 0, removed: 0, changedIds: [] });
    expect(diffModelCells(MODEL, MODEL.replace('value="DB"', 'value="Database"')).changedIds).toEqual(['b']);
  });

  it('reports what the repair of an input fixed and what followed the diagram', async () => {
    const input = await modelPagesFromInput(`${MODEL.replace('value="API"', 'value="R&D"')}</content>\n<parameter name="postLayout">elk`);
    expect(input.repairs).toEqual(['text around the diagram removed', 'attribute values escaped']);
    expect(input.pages[0]!.xml).toContain('value="R&amp;D"');
    expect(leakedArguments(input.trailing, { postLayout: ['elk'] })).toEqual({ postLayout: 'elk' });
    await expect(modelPagesFromInput('<mxGraphModel><root>')).rejects.toThrow(/Write well-formed XML/);
  });

  it('reads every page of an input with its id and name, and picks the page a change is for', async () => {
    const compressed = await compressDiagram(MODEL.replace('value="DB"', 'value="Store"'));
    const file = `<mxfile><diagram id="ov" name="Overview">${MODEL}</diagram><diagram id="dt" name="Details">${compressed}</diagram></mxfile>`;
    const input = await modelPagesFromInput(file);
    expect(input.file).toBe(true);
    expect(input.pages.map((p) => [p.id, p.name, p.xml.includes('Store')])).toEqual([
      ['ov', 'Overview', false],
      ['dt', 'Details', true],
    ]);
    expect((await modelPagesFromInput(MODEL)).pages.map((p) => p.id)).toEqual(['page-1']);
    expect((await modelPagesFromInput(MODEL)).file).toBe(false);
    await expect(modelPagesFromInput('<mxfile></mxfile>')).rejects.toThrow(/no <diagram> page/);
    // By id, then by name (any case), then an input's only page.
    expect(pageForTarget(input.pages, { id: 'dt', name: 'Other' }).id).toBe('dt');
    expect(pageForTarget(input.pages, { id: 'x', name: 'details' }).id).toBe('dt');
    expect(pageForTarget([input.pages[1]!], { id: 'x', name: 'Anything' }).id).toBe('dt');
    // A page of several that matches none is refused, naming the input's pages: never the wrong page.
    expect(() => pageForTarget(input.pages, { id: 'p9', name: 'Flow' })).toThrow(/no page "Flow" \(id p9\).*"Overview" \(id ov\), "Details" \(id dt\)/);
    expect(pageForTarget(input.pages, { id: 'dt', name: 'Details' }).xml).toContain('Store');
  });

  it('diffs pages given as XML or as a cell index alike', () => {
    const cell = fc.record({ id: fc.constantFrom('a', 'b', 'c', 'd'), value: fc.constantFrom('A', 'B', 'x<y'), x: fc.integer({ min: 0, max: 3 }) });
    const page = fc
      .uniqueArray(cell, { selector: (c) => c.id, maxLength: 4 })
      .map(
        (cells) =>
          '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
          cells
            .map(
              (c) =>
                `<mxCell id="${c.id}" value="${c.value.replaceAll('<', '&lt;')}" vertex="1" parent="1"><mxGeometry x="${c.x}" width="10" height="10" as="geometry"/></mxCell>`,
            )
            .join('') +
          '</root></mxGraphModel>',
      );
    fc.assert(
      fc.property(page, page, (a, b) => {
        const expected = diffModelCells(a, b);
        expect(diffModelCells(modelCellIndex(a), modelCellIndex(b))).toEqual(expected);
        expect(diffModelCells(modelCellIndex(a), b)).toEqual(expected);
        expect(diffModelCells(a, modelCellIndex(b))).toEqual(expected);
      }),
    );
  });

  it('refuses what a browser can not read, which draw.io would cut short (D-43)', () => {
    expect(() => checkModelXml(MODEL.replace('style="rounded=1;"', 'style="rounded=1;" style="rounded=0;"'))).toThrow(
      /<mxCell id="a"> has the attribute style twice/,
    );
    expect(() => checkModelXml(MODEL.replace('style="rounded=1;"', 'xlink:href="#x"'))).toThrow(/prefix xlink: in xlink:href, which is not declared/);
    expect(checkModelXml(MODEL.replace('<mxGraphModel>', '<mxGraphModel xmlns:x="urn:x">').replace('style="rounded=1;"', 'x:note="n"')).cells).toBe(5);
    expect(() => checkModelXml(MODEL.replace('value="API"', 'value="A&#1;B"'))).toThrow(/a character XML does not allow in value/);
  });

  // draw.io 32.6.1 checked through the shim: it hangs on the refused pages (updateEdgeParent moves the edge into a cell
  // inside itself, at once or after moving other edges) and handles the kept ones.
  it('refuses an edge whose ends lie in one cell inside the edge, which hangs draw.io, and keeps the others', () => {
    const v = (id: string, parent: string, relative = false) =>
      `<mxCell id="${id}" value="${id}" vertex="1" parent="${parent}"><mxGeometry x="10" y="10" width="20" height="20"${relative ? ' relative="1"' : ''} as="geometry"/></mxCell>`;
    const e = (id: string, parent: string, source?: string, target?: string) =>
      `<mxCell id="${id}" edge="1" parent="${parent}"${source ? ` source="${source}"` : ''}${target ? ` target="${target}"` : ''}><mxGeometry relative="1" as="geometry"/></mxCell>`;
    const page = (...cells: string[]) => `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`;
    /** Each page by name with checkModelXml's refusal, or null when it keeps the page. */
    const refusals = (pages: Record<string, string>) =>
      Object.entries(pages).map(([name, xml]) => {
        try {
          checkModelXml(xml);
          return { name, refusal: null };
        } catch (err) {
          return { name, refusal: (err as Error).message };
        }
      });
    const refused = {
      'a shape and the shape inside it': page(e('E', '1', 'L1', 'L2'), v('L1', 'E'), v('L2', 'L1')),
      'two edges inside an edge inside it': page(e('E', '1', 'F1', 'F2'), e('G', 'E'), e('F1', 'G'), e('F2', 'G')),
      'two labels of an edge inside it': page(e('E', '1', 'La', 'Lb'), e('G', 'E'), v('La', 'G', true), v('Lb', 'G', true)),
      'an edge inside it and its label': page(e('E', '1', 'G', 'LG'), e('G', 'E'), v('LG', 'G', true)),
      'a shape and a label in a group inside it': page(e('E', '1', 'W', 'Lb'), v('G', 'E'), v('W', 'G'), v('Lb', 'G', true)),
      // draw.io first moves Y into A (Y's ends are both B), which carries S into A, inside E.
      'ends that another edge carries inside it': page(e('E', '1', 'S', 'B'), v('A', 'E'), v('B', 'A'), e('Y', '1', 'B', 'B'), v('S', 'Y')),
      // draw.io moves any cell with ends, and reads edge="true" as an edge and a relative geometry only from as="geometry".
      'a shape with ends inside itself': page(
        v('V', '1').replace('vertex="1"', 'vertex="1" source="L1" target="L2"').replace('id="V"', 'id="E"'),
        v('L1', 'E'),
        v('L2', 'L1'),
      ),
      'edge="true"': page(e('E', '1', 'L1', 'L2').replace('edge="1"', 'edge="true"'), v('L1', 'E'), v('L2', 'L1')),
      'relative on the cell, not its geometry': page(e('E', '1', 'P', 'Q'), '<mxCell id="P" parent="E" relative="1"/>', v('Q', 'P')),
      // draw.io walks the tree depth-first and moves E into B before A moves, in any order of these cells.
      'an edge whose end another edge in it moves (B, A, E)': page(v('B', 'E'), e('A', 'B', 'B', 'B'), e('E', '1', 'B', 'A')),
      'an edge whose end another edge in it moves (A, B, E)': page(e('A', 'B', 'B', 'B'), v('B', 'E'), e('E', '1', 'B', 'A')),
      'an edge whose end another edge in it moves (E, B, A)': page(e('E', '1', 'B', 'A'), v('B', 'E'), e('A', 'B', 'B', 'B')),
      'a relative geometry that is not the cell’s': page(
        e('E', '1', 'P', 'Q'),
        '<mxCell id="P" vertex="1" parent="E"><mxGeometry relative="1" as="alt"/><mxGeometry x="1" y="1" width="9" height="9" as="geometry"/></mxCell>',
        v('Q', 'P'),
      ),
    };
    for (const r of refusals(refused)) expect(r).toEqual({ name: r.name, refusal: expect.stringMatching(/edge E connects .* inside the edge/) });
    expect(() => checkModelXml(refused['a shape and the shape inside it'])).toThrow(
      /edge E connects L1 and L2, whose nearest common cell L1 is inside the edge/,
    );
    const kept = {
      'one end inside it': page(v('T', '1'), e('E', '1', 'V', 'T'), v('V', 'E')),
      'one end inside it, the other unset': page(e('E', '1', 'V'), v('V', 'E')),
      'both ends on one shape inside it': page(e('E', '1', 'V', 'V'), v('V', 'E')),
      'two shapes directly inside it': page(e('E', '1', 'V', 'W'), v('V', 'E'), v('W', 'E')),
      'an edge inside it and a shape outside': page(v('T', '1'), e('E', '1', 'G', 'T'), e('G', 'E')),
      'cells inside it, no ends': page(e('E', '1'), e('G', 'E'), e('F1', 'G'), e('F2', 'G'), v('La', 'G', true)),
      'its own label': page(v('a', '1'), e('E', '1', 'a', 'lbl'), v('lbl', 'E', true)),
      'an edge to an edge': page(v('a', '1'), v('b', '1'), e('E1', '1', 'a', 'b'), e('E', '1', 'a', 'E1')),
      // draw.io moves e1 and e2 into v0 and stops there.
      'edges that end on each other': page(v('v0', '1'), e('e2', '1', 'e1', 'v0'), e('e1', '1', 'v0', 'e0'), e('e0', 'v0', 'e2', 'v0')),
      'edges that end on each other, another order': page(v('v0', '1'), e('e1', '1', 'v0', 'e0'), e('e0', 'v0', 'e2', 'v0'), e('e2', '1', 'e1', 'v0')),
      // relative="true" is relative for draw.io: the label counts as the edge itself, which draw.io does not move into.
      'its own label with relative="true", and a shape in it': page(
        e('E', '1', 'P', 'Q'),
        v('P', 'E', true).replace('relative="1"', 'relative="true"'),
        v('Q', 'P'),
      ),
    };
    for (const r of refusals(kept)) expect(r).toEqual({ name: r.name, refusal: null });
    // A long chain of edges that end on each other, written last to first: checked at once, as ordinary pages are.
    const chain = Array.from({ length: 4_000 }, (_, i) => e(`c${i}`, 'g', i ? `c${i - 1}` : 'a', 'b')).reverse();
    const started = performance.now();
    expect(refusals({ chain: page(v('g', '1'), v('a', 'g'), v('b', 'g'), ...chain) })).toEqual([{ name: 'chain', refusal: null }]);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(() => checkModelXml(MODEL.replace('source="a"', 'source="e"'))).toThrow(/edge e ends on itself/);
  });

  it('ends on a parent cycle among the ends of an edge', () => {
    const page = (cells: string) => `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel>`;
    const cycle =
      '<mxCell id="x" vertex="1" parent="y"><mxGeometry relative="1" as="geometry"/></mxCell><mxCell id="y" vertex="1" parent="x"><mxGeometry relative="1" as="geometry"/></mxCell>';
    const edge = (s: string, t: string) => `<mxCell id="E" edge="1" parent="1" source="${s}" target="${t}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
    const outside = '<mxCell id="o" vertex="1" parent="1"><mxGeometry width="10" height="10" as="geometry"/></mxCell>';
    for (const [s, t] of [
      ['x', 'o'],
      ['o', 'x'],
      ['x', 'y'],
    ])
      expect(() => checkModelXml(page(cycle + outside + edge(s!, t!)))).toThrow(/parent cycle/);
  });

  it('names what is wrong', () => {
    const bad = MODEL.replace('target="b"', 'target="zz"').replace('id="b"', 'id="a"');
    expect(() => checkModelXml(bad)).toThrow(/id a is used twice.*target zz/);
    expect(() => checkModelXml('<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>')).toThrow(/needs a layer/);
  });
});
