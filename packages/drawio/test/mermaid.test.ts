import { describe, expect, it } from 'vitest';
import { hasDiagramXml, isFlowchartSource, isMermaidSource, mermaidDiagramType, mermaidLayout, selectsElkLayout, withElkLayout } from '../src';

/**
 * Mermaid sources for the AI tools, ported from drawio-mcp's `shared/mermaid-elk.js` (D-43), with its test cases. That
 * draw.io really lays out a source from `withElkLayout` with ELK is checked against the bundled draw.io in
 * `apps/e2e/tests/web/drawio-ai-shim.spec.ts`.
 */

/** The frontmatter blocks of a source, as draw.io's Mermaid parser sees them (it skips exactly one). */
const blocks = (text: string) =>
  text
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.trim() === '---').length / 2;

describe('Mermaid sources (D-43)', () => {
  it("reads the diagram type as draw.io's getMermaidDiagramType does", () => {
    expect(mermaidDiagramType('flowchart TD\n  A --> B')).toBe('flowchart');
    expect(mermaidDiagramType('graph LR; A-->B')).toBe('graph');
    expect(mermaidDiagramType('sequenceDiagram\n  A->>B: hi')).toBe('sequencediagram');
    expect(mermaidDiagramType('')).toBe('');
    const framed = '\n%% a comment\n---\ntitle: My chart\n---\n\nflowchart LR\n  A --> B';
    expect(mermaidDiagramType(framed)).toBe('flowchart');
    expect(isFlowchartSource(framed)).toBe(true);
    expect(isFlowchartSource('sequenceDiagram\n  A->>B: show graph')).toBe(false);
    expect(isFlowchartSource('classDiagram\n  A <|-- B')).toBe(false);
  });

  it('tells Mermaid from draw.io XML', () => {
    expect(isMermaidSource('sequenceDiagram\n  A->>B: hi')).toBe(true);
    expect(isMermaidSource('C4Context\n  Person(a, "A")')).toBe(true);
    expect(isMermaidSource('<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>')).toBe(false);
    // A label may mention draw.io's tags: the diagram type keyword decides (drawio-mcp's isMermaidSource).
    expect(isMermaidSource('graph TD\n  A["<mxGraphModel>"]')).toBe(true);
    expect(isMermaidSource('Draw me a flowchart')).toBe(false);
    expect(hasDiagramXml('<mxGraphModel><root/></mxGraphModel>')).toBe(true);
    expect(hasDiagramXml('Here it is:\n<mxfile><diagram/></mxfile>')).toBe(true);
    expect(hasDiagramXml('graph TD\n  A["<mxGraphModel>"]')).toBe(true);
    expect(hasDiagramXml('flowchart LR\n  A --> B')).toBe(false);
  });

  it('selects the ELK layout in the frontmatter', () => {
    expect(withElkLayout('flowchart TD\n  A --> B')).toBe('---\nconfig:\n  layout: elk\n---\nflowchart TD\n  A --> B');
    expect(withElkLayout('---\ntitle: My chart\n---\nflowchart TD\n  A --> B')).toBe(
      '---\ntitle: My chart\nconfig:\n  layout: elk\n---\nflowchart TD\n  A --> B',
    );
    expect(withElkLayout('---\nconfig:\n  theme: dark\n---\nflowchart TD\n  A --> B')).toBe(
      '---\nconfig:\n  layout: elk\n  theme: dark\n---\nflowchart TD\n  A --> B',
    );
    expect(withElkLayout('---\nconfig:\n---\nflowchart TD\n  A --> B')).toBe('---\nconfig:\n  layout: elk\n---\nflowchart TD\n  A --> B');
    const crlf = withElkLayout('---\r\ntitle: X\r\n---\r\nflowchart TD\r\n  A --> B');
    expect(crlf.match(/---/g)).toHaveLength(2);
    expect(crlf).toMatch(/title: X/);
  });

  it('leaves a source that already selects a layout as it is', () => {
    for (const source of [
      '---\nconfig:\n  layout: dagre\n---\nflowchart TD\n  A --> B',
      '%%{init: {"flowchart": {"defaultRenderer": "elk"}}}%%\nflowchart TD\n  A --> B',
      '---\nconfig:\n  layout: elk\n---\nflowchart TD\n  A --> B',
    ])
      expect(withElkLayout(source)).toBe(source);
  });

  it('edits the frontmatter draw.io reads, after blank lines or comments, and never adds a second one', () => {
    expect(withElkLayout('\n---\ntitle: Flow\n---\nflowchart TD\n A-->B')).toBe('\n---\ntitle: Flow\nconfig:\n  layout: elk\n---\nflowchart TD\n A-->B');
    // draw.io reads a frontmatter only at the start of the trimmed source: one after comments moves above them.
    expect(withElkLayout('%% note\n---\ntitle: Flow\n---\nflowchart TD\n A-->B')).toBe(
      '---\ntitle: Flow\nconfig:\n  layout: elk\n---\n%% note\nflowchart TD\n A-->B',
    );
    expect(withElkLayout('%%{init: {"theme":"dark"}}%%\n---\ntitle: Flow\n---\nflowchart TD\n A-->B')).toBe(
      '---\ntitle: Flow\nconfig:\n  layout: elk\n---\n%%{init: {"theme":"dark"}}%%\nflowchart TD\n A-->B',
    );
    expect(withElkLayout('%% note\n\nflowchart TD\n A-->B')).toBe('---\nconfig:\n  layout: elk\n---\n%% note\n\nflowchart TD\n A-->B');
    for (const source of [
      'flowchart TD\n  A --> B',
      '\n---\ntitle: Flow\n---\nflowchart TD\n A-->B',
      '  \n\n---\ntitle: Flow\n---\nflowchart TD\n A-->B',
      '%% note\n---\ntitle: Flow\n---\nflowchart TD\n A-->B',
      '---\r\ntitle: X\r\n---\r\nflowchart TD\r\n  A --> B',
    ]) {
      const out = withElkLayout(source);
      expect(blocks(out)).toBe(1);
      expect(out.trimStart().startsWith('---')).toBe(true);
      expect(mermaidDiagramType(out)).toBe('flowchart');
      expect(selectsElkLayout(out)).toBe(true);
    }
  });

  it('reads the layout a source selects itself, and only from its frontmatter or a directive', () => {
    expect(mermaidLayout('flowchart TD\n  A --> B')).toBeNull();
    expect(mermaidLayout('---\nconfig:\n  layout: dagre\n---\nflowchart TD\n A-->B')).toBe('dagre');
    expect(mermaidLayout('\n---\nconfig:\n  layout: elk.mrtree\n---\nflowchart TD\n A-->B')).toBe('elk.mrtree');
    expect(mermaidLayout('%%{init: {"flowchart": {"defaultRenderer": "dagre-wrapper"}}}%%\nflowchart TD\n A-->B')).toBe('dagre-wrapper');
    // A label that mentions defaultRenderer selects nothing, so ELK can still be selected.
    expect(mermaidLayout('flowchart TD\n  A["set defaultRenderer: dagre"] --> B')).toBeNull();
    expect(withElkLayout('flowchart TD\n  A["set defaultRenderer"] --> B')).toBe(
      '---\nconfig:\n  layout: elk\n---\nflowchart TD\n  A["set defaultRenderer"] --> B',
    );
    expect(selectsElkLayout('---\nconfig:\n  layout: elk\n---\nflowchart TD\n A-->B')).toBe(true);
    expect(selectsElkLayout('---\nconfig:\n  layout: elk.stress\n---\nflowchart TD\n A-->B')).toBe(true);
    expect(selectsElkLayout('%%{init: {"flowchart": {"defaultRenderer": "elk"}}}%%\nflowchart TD\n A-->B')).toBe(true);
    expect(selectsElkLayout('---\nconfig:\n  layout: dagre\n---\nflowchart TD\n A-->B')).toBe(false);
    expect(selectsElkLayout('flowchart TD\n A-->B')).toBe(false);
  });

  // draw.io 32.6.1's Mermaid converter, checked against the bundled draw.io: it reads `config` of a frontmatter at the
  // start of the trimmed source and the init directives right after it, nothing else, and compares values exactly.
  it('reads the config only where draw.io reads it', () => {
    const flow = 'flowchart TD\n A-->B';
    // Not read: a frontmatter after a comment, a layout outside config, a directive after the diagram.
    expect(mermaidLayout(`%% c\n---\nconfig:\n  layout: dagre\n---\n${flow}`)).toBeNull();
    expect(mermaidLayout(`---\nlayout: dagre\n---\n${flow}`)).toBeNull();
    expect(mermaidLayout(`${flow}\n%%{init: {"flowchart": {"defaultRenderer": "elk"}}}%%`)).toBeNull();
    expect(mermaidLayout(`%% c\n%%{init: {"layout": "dagre"}}%%\n${flow}`)).toBeNull();
    // Read: directives at the start (also with ' quotes, or initialize), after a frontmatter, over it.
    expect(mermaidLayout(`%%{init: {'layout': 'dagre'}}%%\n${flow}`)).toBe('dagre');
    expect(mermaidLayout(`%%{initialize: {"layout": "dagre"}}%%\n${flow}`)).toBe('dagre');
    expect(mermaidLayout(`---\nconfig:\n  layout: elk\n---\n%%{init: {"layout": "dagre"}}%%\n${flow}`)).toBe('dagre');
    expect(mermaidLayout(`---\nconfig: {"layout": "dagre"}\n---\n${flow}`)).toBe('dagre');
    expect(mermaidLayout(`---\nconfig:\n  layout: "dagre"\n---\n${flow}`)).toBe('dagre');
    expect(mermaidLayout(`\u00a0\n\ufeff---\nconfig:\n\u00a0 layout: dagre\n---\n${flow}`)).toBe('dagre');
    expect(mermaidLayout('flowchart-elk TD\n A-->B')).toBe('elk');
    // Exact values: draw.io knows elk and its elk.* layouts, case-sensitively, and defaultRenderer elk under another layout.
    expect(selectsElkLayout(`---\nconfig:\n  layout: ELK\n---\n${flow}`)).toBe(false);
    expect(selectsElkLayout(`---\nconfig:\n  layout: elk.layered\n---\n${flow}`)).toBe(false);
    expect(selectsElkLayout(`---\nconfig:\n  layout: elk.sporeOverlap\n---\n${flow}`)).toBe(true);
    expect(selectsElkLayout(`---\nconfig:\n  layout: dagre\n  flowchart:\n    defaultRenderer: elk\n---\n${flow}`)).toBe(true);
    expect(selectsElkLayout('flowchart-elk TD\n A-->B')).toBe(true);
    expect(isFlowchartSource('flowchart-elk TD\n A-->B')).toBe(true);
  });

  it('selects ELK in an inline config, under any config block, and after unusual blank lines', () => {
    const flow = 'flowchart TD\n A-->B';
    expect(withElkLayout(`---\nconfig: {"theme": "forest"}\n---\n${flow}`)).toBe(`---\nconfig: {"theme":"forest","layout":"elk"}\n---\n${flow}`);
    // A config draw.io cannot read as an object gets a config after it, which draw.io reads instead.
    expect(withElkLayout(`---\nconfig: {theme: forest}\n---\n${flow}`)).toBe(`---\nconfig: {theme: forest}\nconfig:\n  layout: elk\n---\n${flow}`);
    expect(withElkLayout(`---\nconfig:\n    flowchart:\n      curve: basis\n---\n${flow}`)).toBe(
      `---\nconfig:\n    layout: elk\n    flowchart:\n      curve: basis\n---\n${flow}`,
    );
    expect(withElkLayout(`---\r\nconfig:\r\n  theme: dark\r\n---\r\n${flow}`)).toBe(`---\r\nconfig:\r\n  layout: elk\r\n  theme: dark\r\n---\r\n${flow}`);
    expect(withElkLayout(`\u00a0\n---\ntitle: Flow\n---\n${flow}`)).toBe(`\u00a0\n---\ntitle: Flow\nconfig:\n  layout: elk\n---\n${flow}`);
    expect(withElkLayout(`%%{init: {\n  "theme": "dark"\n}}%%\n---\ntitle: T\n---\n${flow}`)).toBe(
      `---\ntitle: T\nconfig:\n  layout: elk\n---\n%%{init: {\n  "theme": "dark"\n}}%%\n${flow}`,
    );
    for (const source of [
      `---\nconfig: {"theme": "forest"}\n---\n${flow}`,
      `\ufeff---\ntitle: Flow\n---\n${flow}`,
      `  %% c\n${flow}`,
      `---\ntitle: T\nconfig:\n  theme: dark\nother: 1\n---\n${flow}`,
      `---\nconfig:\n  theme: dark\n  themeCSS:\n    - a\n---\n${flow}`,
    ]) {
      const out = withElkLayout(source);
      expect(blocks(out)).toBe(1);
      expect(selectsElkLayout(out)).toBe(true);
    }
  });

  it('reads a source of many lines in linear time', () => {
    for (const source of ['%%{\n'.repeat(100_000), '%% c\n'.repeat(100_000), `---\n${'a: b\n'.repeat(100_000)}---\n`]) {
      const started = performance.now();
      withElkLayout(`${source}flowchart TD\n A-->B`);
      selectsElkLayout(`${source}flowchart TD\n A-->B`);
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it('writes the key into the part of the frontmatter draw.io reads, which ends at the first ---', () => {
    const flow = 'flowchart TD\n A-->B';
    for (const source of [
      `---\n# ---------- look ----------\nconfig:\n  theme: dark\n---\n${flow}`,
      `---\ntitle: Login --- Flow\nconfig:\n  theme: dark\n---\n${flow}`,
      `---\ntitle: Q3---Q4\n---\n${flow}`,
    ]) {
      const out = withElkLayout(source);
      expect(selectsElkLayout(out)).toBe(true);
      expect(blocks(out)).toBe(1);
    }
    expect(withElkLayout(`---\ntitle: Q3---Q4\n---\n${flow}`)).toBe(`---\nconfig:\n  layout: elk\ntitle: Q3---Q4\n---\n${flow}`);
  });

  it('finds a flowchart where draw.io’s converter finds it: after indented comments and directives over several lines', () => {
    const flow = 'flowchart TD\n A-->B';
    for (const source of [
      `  %% c\n${flow}`,
      `%% a\n  %% b\n${flow}`,
      `%%{init: {\n  "theme": "dark"\n}}%%\n${flow}`,
      `%%{\n  init: {}\n}%%\n${flow}`,
      `mermaid\n${flow}`,
    ])
      expect(isFlowchartSource(source)).toBe(true);
    expect(isFlowchartSource('Flowchart: TD\n A-->B')).toBe(true);
    expect(selectsElkLayout('  %% c\nflowchart-elk TD\n A-->B')).toBe(true);
  });

  it('leaves a source whose config has a layout of its own as it is, whatever its value', () => {
    const flow = 'flowchart TD\n A-->B';
    for (const source of [
      `---\nconfig:\n  layout: null\n---\n${flow}`,
      `---\nconfig:\n  layout: 1\n---\n${flow}`,
      `---\nconfig:\n  layout:\n---\n${flow}`,
      `%%{init: {"layout": null}}%%\n${flow}`,
    ])
      expect(withElkLayout(source)).toBe(source);
  });

  it('never merges a config into a prototype (CodeQL js/prototype-pollution-utility)', () => {
    const flow = 'flowchart TD\n A-->B';
    for (const source of [
      `%%{init: {"__proto__": {"layout": "elk", "polluted": 1}}}%%\n${flow}`,
      `%%{init: {"constructor": {"prototype": {"layout": "elk", "polluted": 1}}}}%%\n${flow}`,
      `---\nconfig: {"__proto__": {"layout": "elk", "polluted": 1}}\n---\n${flow}`,
    ]) {
      expect({ source, elk: selectsElkLayout(source) }).toEqual({ source, elk: false });
      expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
      expect(({} as { layout?: unknown }).layout).toBeUndefined();
    }
  });

  it('reads what draw.io reads of special keys, arrays and nesting, and never throws', () => {
    const flow = 'flowchart TD\n A-->B';
    // draw.io ignores a frontmatter with a key named hasOwnProperty (its clean-up throws on it).
    expect(selectsElkLayout(`---\nhasOwnProperty: 1\nconfig:\n  layout: elk\n---\n${flow}`)).toBe(false);
    // A key __proto__ gives draw.io's frontmatter object a prototype, through which it reads config.
    expect(mermaidLayout(`---\n__proto__: {"config": {"layout": "dagre"}}\n---\n${flow}`)).toBe('dagre');
    // Arrays merge like objects, and any flowchart value counts.
    expect(selectsElkLayout(`---\nconfig:\n  flowchart:\n    defaultRenderer: elk\n---\n%%{init: {"flowchart": []}}%%\n${flow}`)).toBe(true);
    const nested = `---\ntitle: ${'['.repeat(20_000)}x${']'.repeat(20_000)}\n---\n${flow}`;
    const deep = `---\nconfig: ${'{"a":'.repeat(20_000)}1${'}'.repeat(20_000)}\n---\n${flow}`;
    for (const source of [nested, deep]) {
      expect(() => selectsElkLayout(source)).not.toThrow();
      expect(() => withElkLayout(source)).not.toThrow();
    }
  });
});
