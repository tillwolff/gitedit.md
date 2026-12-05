import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyFrontMatter, numberedLines, quotedEdits, versionOf, yamlValue } from '../src';

const apply = (text: string, edits: readonly { from: number; to: number; insert: string }[]) => {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.from - a.from)) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return out;
};

describe('quoted edits (FR-AI-15)', () => {
  const page = '# Deploy\n\nRun the smoke tests.\n\nThen deploy.\n';

  it('replaces text that occurs exactly once', () => {
    const edits = quotedEdits(page, [{ old: 'Run the smoke tests.', new: 'Run the smoke tests with `make smoke`.' }]);
    expect(apply(page, edits)).toBe('# Deploy\n\nRun the smoke tests with `make smoke`.\n\nThen deploy.\n');
  });

  it('refuses missing, repeated and overlapping quotes with a reason', () => {
    expect(() => quotedEdits(page, [{ old: 'Nope', new: '' }])).toThrow(/not found/);
    expect(() => quotedEdits('a a', [{ old: 'a', new: 'b' }])).toThrow(/more than once/);
    expect(() =>
      quotedEdits(page, [
        { old: 'Run the', new: '' },
        { old: 'the smoke', new: '' },
      ]),
    ).toThrow(/overlap/);
    expect(() => quotedEdits(page, [{ old: '    3\tRun the smoke tests.', new: '' }])).toThrow(/line numbers/);
  });

  it('leaves out the lines a quote only repeats, so only the new line is changed and marked (FR-AI-27)', () => {
    const list = '- Event bus: Postgres tables.\n- Hotfix: A fix outside the release train.\n- Incident: An outage.\n';
    const edits = quotedEdits(list, [
      {
        old: '- Event bus: Postgres tables.\n- Hotfix: A fix outside the release train.',
        new: '- Event bus: Postgres tables.\n- Feature flag: A setting.\n- Hotfix: A fix outside the release train.',
      },
    ]);
    const at = list.indexOf('- Hotfix');
    expect(edits).toEqual([{ from: at, to: at, insert: '- Feature flag: A setting.\n' }]);
    // A change inside one line keeps the whole quote, also when the quote starts in the middle of a line.
    expect(quotedEdits(page, [{ old: 'Run the smoke tests.', new: 'Run the tests.' }])).toEqual([
      { from: page.indexOf('Run'), to: page.indexOf('Run') + 'Run the smoke tests.'.length, insert: 'Run the tests.' },
    ]);
    expect(quotedEdits(page, [{ old: 'smoke tests.', new: 'quick smoke tests.' }])).toEqual([
      { from: page.indexOf('smoke'), to: page.indexOf('smoke') + 'smoke tests.'.length, insert: 'quick smoke tests.' },
    ]);
  });

  it('property: leaving out the shared lines gives the same text as replacing the whole quote', () => {
    const chunk = fc.array(fc.constantFrom('a', 'b', ' ', '\n'), { maxLength: 12 }).map((c) => c.join(''));
    fc.assert(
      fc.property(chunk, chunk, chunk, chunk, fc.boolean(), fc.boolean(), (before, inner, after, replacement, keepStart, keepEnd) => {
        // The markers occur only in the quote, so it is found exactly once.
        const quote = `\u0000${inner}\u0001`;
        const text = `${before}${quote}${after}`;
        const next = `${keepStart ? '\u0000' : ''}${replacement}${keepEnd ? '\u0001' : ''}`;
        expect(apply(text, quotedEdits(text, [{ old: quote, new: next }]))).toBe(`${before}${next}${after}`);
      }),
    );
  });

  it('leaves every byte outside the quote unchanged (FR-EDIT-02)', () => {
    fc.assert(
      fc.property(fc.string(), fc.string({ minLength: 1 }), fc.string(), fc.string(), (before, quote, after, insert) => {
        const marker = `\u0000${quote}\u0001`;
        if (before.includes(marker) || after.includes(marker)) return;
        const text = before + marker + after;
        const out = apply(text, quotedEdits(text, [{ old: marker, new: insert }]));
        expect(out).toBe(before + insert + after);
      }),
    );
  });

  it('versions differ when the text does', () => {
    expect(versionOf(page)).toBe(versionOf(page));
    expect(versionOf(page)).not.toBe(versionOf(`${page} `));
  });

  it('pages long texts by line', () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
    const r = numberedLines(text, 3, 2);
    expect(r.body).toBe('    3\tline 3\n    4\tline 4');
    expect(r.note).toMatch(/lines 3-4 of 10.*startLine: 5/);
  });
});

describe('front matter (FR-AI-23)', () => {
  it('sets, replaces and removes fields, keeping the others byte for byte', () => {
    const text = '---\ntitle: Deploy\n# owner below\nowner: "@platform"\ntags:\n  - deploy\n  - ops\n---\n\n# Deploy\n';
    const edit = applyFrontMatter(text, { description: 'Ship a release.', tags: ['deploy'], owner: null })!;
    expect(apply(text, [edit])).toBe('---\ntitle: Deploy\n# owner below\ntags: [deploy]\ndescription: Ship a release.\n---\n\n# Deploy\n');
  });

  it('adds a block when the page has none', () => {
    const edit = applyFrontMatter('# Page\n', { status: 'draft' })!;
    expect(apply('# Page\n', [edit])).toBe('---\nstatus: draft\n---\n\n# Page\n');
  });

  it('returns null when nothing changes', () => {
    expect(applyFrontMatter('---\nstatus: draft\n---\n', { status: 'draft' })).toBeNull();
  });

  it('quotes strings YAML would read differently', () => {
    expect(yamlValue('yes')).toBe('"yes"');
    expect(yamlValue('1.0')).toBe('"1.0"');
    expect(yamlValue('a: b')).toBe('"a: b"');
    expect(yamlValue('Plain text')).toBe('Plain text');
  });
});
