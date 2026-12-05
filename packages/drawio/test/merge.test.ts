import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { canonicalDiagramXml, compressDiagram, mergeDiagrams, modelCells, diagramModelPages } from '../src/index';

/**
 * An open diagram's changes not written yet combined with a change made on disk (FR-REPO-09, D-38): pages, cells,
 * attributes and style keys merge three ways; what both changed differently is a conflict with a label.
 */
const cell = (id: string, label: string, x: number, style = 'rounded=1;whiteSpace=wrap;html=1;') =>
  `<mxCell id="${id}" value="${label}" style="${style}" vertex="1" parent="1"><mxGeometry x="${x}" y="0" width="120" height="60" as="geometry" /></mxCell>`;
const edge = (id: string, source: string, target: string) =>
  `<mxCell id="${id}" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="${source}" target="${target}"><mxGeometry relative="1" as="geometry" /></mxCell>`;
const page = (id: string, name: string, cells: readonly string[], grid = '10') =>
  `<diagram id="${id}" name="${name}"><mxGraphModel dx="800" dy="600" grid="1" gridSize="${grid}"><root><mxCell id="0" /><mxCell id="1" parent="0" />${cells.join('')}</root></mxGraphModel></diagram>`;
const file = (...pages: readonly string[]) => `<mxfile host="GitEdit">${pages.join('')}</mxfile>`;

const BASE_CELLS = [cell('web', 'Web app', 0), cell('api', 'API', 200), cell('db', 'Database', 400), edge('e1', 'web', 'api'), edge('e2', 'api', 'db')];
const BASE = file(page('p1', 'Overview', BASE_CELLS));
const withCells = (cells: readonly string[]) => file(page('p1', 'Overview', cells));
const replaced = (from: string, to: string) => withCells(BASE_CELLS.map((c) => (c === from ? to : c)));
const same = async (a: string, b: string) => expect(await canonicalDiagramXml(a)).toBe(await canonicalDiagramXml(b));
const labels = async (xml: string) => modelCells((await diagramModelPages(xml))[0]!.xml).map((c) => c.label);

describe('mergeDiagrams (D-38)', () => {
  it('combines changes of different shapes, and of different properties of one shape', async () => {
    // Different shapes: the user renamed the web app, another program the database.
    const m1 = await mergeDiagrams(BASE, replaced(BASE_CELLS[0]!, cell('web', 'Browser', 0)), replaced(BASE_CELLS[2]!, cell('db', 'Postgres', 400)));
    expect(m1.conflicts).toEqual([]);
    expect(await labels(m1.xml())).toEqual(['', '', 'Browser', 'API', 'Postgres', '', '']);
    // One shape: moved here, renamed there; style keys: filled here, font colour there.
    const mine = replaced(BASE_CELLS[1]!, cell('api', 'API', 260, 'rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;'));
    const theirs = replaced(BASE_CELLS[1]!, cell('api', 'API gateway', 200, 'rounded=1;whiteSpace=wrap;html=1;fontColor=#333333;'));
    const m2 = await mergeDiagrams(BASE, mine, theirs);
    expect(m2.conflicts).toEqual([]);
    await same(m2.xml(), replaced(BASE_CELLS[1]!, cell('api', 'API gateway', 260, 'rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;fontColor=#333333;')));
  });

  it('keeps what each side added and what one side deleted that the other left alone', async () => {
    const mine = withCells([...BASE_CELLS, cell('cache', 'Cache', 600)]);
    const theirs = withCells([...BASE_CELLS.filter((c) => !c.includes('id="e2"')), cell('queue', 'Queue', 800)]);
    const m = await mergeDiagrams(BASE, mine, theirs);
    expect(m.conflicts).toEqual([]);
    // Each addition stays after the cell it follows on its side.
    expect(await labels(m.xml())).toEqual(['', '', 'Web app', 'API', 'Database', '', 'Queue', 'Cache']);
  });

  it('asks where both changed the same property, or one deleted what the other changed, naming the shape or connector', async () => {
    const mine = withCells([cell('web', 'Browser', 0), cell('api', 'API', 200), BASE_CELLS[2]!, BASE_CELLS[3]!, edge('e2', 'api', 'web')]);
    const theirs = withCells([cell('web', 'Frontend', 0), BASE_CELLS[1]!, BASE_CELLS[2]!, BASE_CELLS[3]!]);
    const m = await mergeDiagrams(BASE, mine, theirs);
    expect(m.conflicts).toEqual([
      { id: 'p1/web', index: 1, pageId: 'p1', pageName: 'Overview', kind: 'shape', label: 'Browser', mine: 'changed', theirs: 'changed' },
      { id: 'p1/e2', index: 2, pageId: 'p1', pageName: 'Overview', kind: 'connector', label: 'API → Browser', mine: 'changed', theirs: 'deleted' },
    ]);
    // Undecided keeps the user's version; each choice takes its side, a deletion included.
    expect(await labels(m.xml())).toEqual(['', '', 'Browser', 'API', 'Database', '', '']);
    const theirsChosen = m.xml({ 'p1/web': 'theirs', 'p1/e2': 'theirs' });
    expect(await labels(theirsChosen)).toEqual(['', '', 'Frontend', 'API', 'Database', '']);
  });

  it('a connector whose end the other side deleted keeps its route; a shape in a layer the other side deleted moves to the first layer', async () => {
    const mine = withCells([
      ...BASE_CELLS,
      edge('e3', 'db', 'web'),
      `<mxCell id="layer2" parent="0" />`,
      `<mxCell id="note" value="Note" vertex="1" parent="layer2"><mxGeometry x="0" y="100" width="80" height="40" as="geometry" /></mxCell>`,
    ]);
    const base = withCells([...BASE_CELLS, `<mxCell id="layer2" parent="0" />`]);
    const theirs = withCells(BASE_CELLS.filter((c) => !c.includes('id="db"') && !c.includes('id="e2"')));
    const m = await mergeDiagrams(base, mine, theirs);
    expect(m.conflicts).toEqual([]);
    const xml = m.xml();
    expect(xml).toContain('<mxCell id="e3" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" target="web">');
    expect(xml).toContain('<mxCell id="note" value="Note" vertex="1" parent="1">');
    expect(xml).not.toContain('id="layer2"');
  });

  it('pages: added on either side, deleted on one side and changed on the other (a choice), settings that clash (a choice)', async () => {
    const extra = page('p2', 'Deploy', [cell('ci', 'CI', 0)]);
    const base = file(page('p1', 'Overview', BASE_CELLS), extra);
    const mine = file(page('p1', 'Overview', BASE_CELLS, '20'), page('p2', 'Deploy', [cell('ci', 'CI server', 0)]), page('p3', 'Mine', []));
    const theirs = file(page('p1', 'Overview', BASE_CELLS, '5'), page('p4', 'Theirs', []));
    const m = await mergeDiagrams(base, mine, theirs);
    expect(m.conflicts.map((c) => [c.id, c.kind, c.label, c.mine, c.theirs])).toEqual([
      ['p1:settings', 'settings', 'Overview', 'changed', 'changed'],
      ['p2', 'page', 'Deploy', 'changed', 'deleted'],
    ]);
    const names = async (xml: string) => (await diagramModelPages(xml)).map((p) => p.name);
    expect(await names(m.xml())).toEqual(['Overview', 'Theirs', 'Deploy', 'Mine']);
    expect(await names(m.xml({ p2: 'theirs' }))).toEqual(['Overview', 'Theirs', 'Mine']);
    expect(m.xml({ 'p1:settings': 'theirs' })).toContain('gridSize="5"');
    expect(m.xml()).toContain('gridSize="20"');
    // One page on its own (its picture): only that page.
    expect(await names(m.pageXml('p3')!)).toEqual(['Mine']);
    expect(m.pageXml('p2', { p2: 'theirs' })).toBeNull();
  });

  it('reads compressed pages and bare models; a version that is no diagram is one choice of the whole', async () => {
    const theirsModel = `<mxGraphModel grid="1" gridSize="10"><root><mxCell id="0" /><mxCell id="1" parent="0" />${[...BASE_CELLS.slice(0, 2), cell('db', 'Postgres', 400), ...BASE_CELLS.slice(3)].join('')}</root></mxGraphModel>`;
    const theirs = `<mxfile host="Other"><diagram id="p1" name="Overview">${await compressDiagram(theirsModel)}</diagram></mxfile>`;
    const m = await mergeDiagrams(BASE, replaced(BASE_CELLS[0]!, cell('web', 'Browser', 0)), theirs);
    expect(m.conflicts).toEqual([]);
    expect(await labels(m.xml())).toEqual(['', '', 'Browser', 'API', 'Postgres', '', '']);

    const broken = await mergeDiagrams(BASE, BASE, '<mxfile><diagram');
    expect(broken.conflicts).toEqual([expect.objectContaining({ id: 'diagram', kind: 'diagram' })]);
    expect(broken.xml({ diagram: 'theirs' })).toBe('<mxfile><diagram');
    expect(broken.xml()).toBe(BASE);
  });

  it('invariant: a side that changed nothing takes the other side as it is; equal changes are taken once', async () => {
    const change = fc.record({
      label: fc.constantFrom('Web app', 'Browser', 'Frontend'),
      x: fc.constantFrom(0, 40, 80),
      fill: fc.constantFrom('', 'fillColor=#fff;', 'fillColor=#000;'),
      drop: fc.boolean(),
      add: fc.boolean(),
    });
    const version = (c: { label: string; x: number; fill: string; drop: boolean; add: boolean }) =>
      withCells([
        cell('web', c.label, c.x, `rounded=1;whiteSpace=wrap;html=1;${c.fill}`),
        ...BASE_CELLS.slice(1, c.drop ? 2 : 3),
        ...(c.add ? [cell('extra', 'Extra', 600)] : []),
      ]);
    await fc.assert(
      fc.asyncProperty(change, change, async (a, b) => {
        const [base, mine] = [version(a), version(b)];
        await same((await mergeDiagrams(base, mine, base)).xml(), mine);
        await same((await mergeDiagrams(base, base, mine)).xml(), mine);
        const both = await mergeDiagrams(base, mine, mine);
        expect(both.conflicts).toEqual([]);
        await same(both.xml(), mine);
      }),
      { numRuns: 60 },
    );
  });
});
