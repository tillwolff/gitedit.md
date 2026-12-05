import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyEdits, FILES, MAX_REFERENCE_CHARS, provenance } from '../scripts/ai-references.mjs';

/** The AI references from jgraph/drawio-mcp (FR-AI-42, D-43), as `pnpm --filter @gitedit/drawio run update-ai-references` wrote them. */
const dir = join(import.meta.dirname, '../webapp/gitedit/ai');
type Pin = { files: Record<string, { source: string; commit: string; sha256: string }> };
const pin = JSON.parse(readFileSync(join(dir, 'drawio-mcp.json'), 'utf8')) as Pin;

describe('the bundled drawio-mcp references (D-43)', () => {
  it('are the files the pin lists, each from the commit it names and short enough to read in one call', () => {
    expect(Object.keys(pin.files).toSorted()).toEqual(FILES.map((f) => f.name).toSorted());
    for (const f of FILES) {
      const entry = pin.files[f.name]!;
      expect(entry.source).toBe(f.source);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      if (f.license) continue;
      const text = readFileSync(join(dir, f.name), 'utf8');
      expect({ file: f.name, provenance: text.startsWith(provenance(f, entry.commit)), fits: text.length <= MAX_REFERENCE_CHARS }).toEqual({
        file: f.name,
        provenance: true,
        fits: true,
      });
    }
  });

  it('point the model at nothing it cannot read', () => {
    const linking = ['xml-reference.md', 'style-reference.md', 'mermaid-reference.md', 'xml-essentials.md'].filter((name) =>
      /github\.com/.test(readFileSync(join(dir, name), 'utf8')),
    );
    expect(linking).toEqual([]);
  });

  it('apply each edit exactly once, or fail the update', () => {
    expect(applyEdits('x.md', 'a link b', [['link', 'tool']])).toBe('a tool b');
    expect(() => applyEdits('x.md', 'a b', [['link', 'tool']])).toThrow(/exactly once/);
    expect(() => applyEdits('x.md', 'link link', [['link', 'tool']])).toThrow(/exactly once/);
  });
});
