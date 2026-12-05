import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  chatSystemPrompt,
  DIAGRAM_LAYOUT_VALUES,
  DRAWIO_XML_ESSENTIALS,
  MAX_DESCRIPTION_CHARS,
  SYSTEM_PROMPT_VERSION,
  TOOL_DEFINITIONS,
  toolDefinition,
} from '../src';

/** The diagram tools follow draw.io's official MCP servers (jgraph/drawio-mcp, FR-AI-42, D-43). */
const references = join(import.meta.dirname, '../../drawio/webapp/gitedit/ai');

describe("the diagram tools carry draw.io's official guidance (D-43)", () => {
  it('keeps every tool description short enough for clients that index them', () => {
    expect(TOOL_DEFINITIONS.filter((t) => t.description.length > MAX_DESCRIPTION_CHARS).map((t) => t.name)).toEqual([]);
  });

  it("puts drawio-mcp's XML rules into create_diagram, as its open_drawio_xml does", () => {
    expect(toolDefinition('create_diagram')!.description).toContain(DRAWIO_XML_ESSENTIALS);
    expect(toolDefinition('edit_diagram')!.description).toContain('the XML rules in the create_diagram description apply');
  });

  it('offers the layout values of one table in both diagram tools', () => {
    for (const name of ['create_diagram', 'edit_diagram']) {
      const properties = (toolDefinition(name)!.inputSchema as unknown as { properties: Record<string, { enum?: readonly string[] }> }).properties;
      for (const key of Object.keys(DIAGRAM_LAYOUT_VALUES) as (keyof typeof DIAGRAM_LAYOUT_VALUES)[])
        expect(properties[key]!.enum).toEqual(DIAGRAM_LAYOUT_VALUES[key]);
    }
  });

  it('uses the bundled xml-essentials.md, from the commit the pin names', () => {
    const file = readFileSync(join(references, 'xml-essentials.md'), 'utf8');
    const pin = JSON.parse(readFileSync(join(references, 'drawio-mcp.json'), 'utf8')) as { files: Record<string, { commit: string }> };
    const [provenance, ...rest] = file.split('\n');
    expect(provenance).toContain(`shared/xml-essentials.md at ${pin.files['xml-essentials.md']!.commit}`);
    expect(rest.join('\n').trimEnd()).toBe(DRAWIO_XML_ESSENTIALS);
  });

  it('tells the chat when to read which reference (prompt version 4, kept in 5)', () => {
    expect(SYSTEM_PROMPT_VERSION).toBe(5);
    const prompt = chatSystemPrompt({
      repository: 'acme/platform',
      branch: 'main',
      docsRoots: ['docs/'],
      access: 'edit',
      wholeRepository: false,
      today: '2026-10-28',
    });
    expect(prompt).toContain('get_drawio_reference "mermaid" before your first Mermaid diagram');
    expect(prompt).toContain('search_shapes only for industry icons');
    expect(prompt).not.toContain('read get_drawio_reference first');
  });
});
