import { describe, expect, it } from 'vitest';
import { createMarkdownWorkerApi } from '../../src/workers/markdownCore';

describe('markdown worker (render, diff, merge)', () => {
  it('classifies links against the file list and resolves assets to gitedit-asset://', async () => {
    const md = createMarkdownWorkerApi({ code: null });
    await md.setRepository({ repoId: 'r1', docsRoot: 'docs' });
    const text = '# T\n\n[a](a.md) [gone](gone.md) [dir](sub/) [x](https://example.com)\n\n![img](img/p.png)\n';
    const before = await md.render({ path: 'docs/t.md', text, rev: null, theme: 'light' });
    // Without a file list, links are classified by shape only.
    expect(before.links.find((l) => l.href === 'gone.md')?.kind).toBe('internal-page');
    await md.setFiles(1, ['docs/t.md', 'docs/a.md', 'docs/sub/x.md', 'docs/img/p.png']);
    const r = await md.render({ path: 'docs/t.md', text, rev: null, theme: 'light' });
    const kind = (href: string) => r.links.find((l) => l.href === href)?.kind;
    expect([kind('a.md'), kind('gone.md'), kind('sub/'), kind('https://example.com')]).toEqual(['internal-page', 'broken', 'internal-page', 'external']);
    expect(r.blocks.map((b) => b.html).join('')).toContain('gitedit-asset://r1/worktree/docs/img/p.png');
    // A stale list never replaces a newer one.
    await md.setFiles(0, []);
    expect((await md.render({ path: 'docs/t.md', text, rev: null, theme: 'light' })).links.find((l) => l.href === 'a.md')?.kind).toBe('internal-page');
  });

  // Regression (FR-GIT-03, FR-GIT-07): Read and the Source split preview rendered git's markers as Markdown, so the line
  // above `=======` became a large heading and `<<<<<<<` / `>>>>>>>` paragraph text and quotes.
  it("shows the regions between git's markers as their lines, where the checks find them, and the rest as Markdown", async () => {
    const md = createMarkdownWorkerApi({ code: null });
    const conflict = '<<<<<<< Updated upstream\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes';
    const text = [
      '# Legacy',
      '',
      'Heading with an underline',
      '=======',
      '',
      conflict,
      '',
      '==========',
      '',
      '```text',
      '<<<<<<< HEAD',
      'Our line.',
      '=======',
      'Their line.',
      '>>>>>>> feature',
      '```',
      '',
    ].join('\n');
    for (const variant of ['page', 'preview'] as const) {
      const r = await md.render({ path: 'docs/legacy.md', text, rev: null, theme: 'light', variant });
      expect(r.blocks.map((b) => b.kind)).toEqual(['heading', 'heading', 'conflict', 'paragraph', 'code']);
      // A setext underline outside a conflict is a heading, as before; nothing in the conflict is.
      expect(r.outline.map((o) => o.text)).toEqual(['Legacy', 'Heading with an underline']);
      const region = r.blocks[2]!;
      expect([region.from, region.to]).toEqual([text.indexOf(conflict), text.indexOf(conflict) + conflict.length]);
      for (const line of conflict.split('\n')) {
        const from = text.indexOf(line, region.from);
        expect(region.html).toContain(`data-src-from="${from}" data-src-to="${from + line.length}">${line.replace(/</g, '&#x3C;')}</div>`);
      }
      expect(region.html).toContain('Mark resolved in Changes');
      // A long `==========` line is a paragraph, and the example in the fenced code block stays code.
      expect(r.blocks[3]!.html).toContain('==========');
      expect(r.blocks[4]!.html).toContain('<code>&lt;&lt;&lt;&lt;&lt;&lt;&lt; HEAD\nOur line.');
      expect(r.blocks[4]!.html).not.toContain('ge-conflict');
    }
  });

  it('diffs pages into the Changes/Compare view models', async () => {
    const md = createMarkdownWorkerApi({ code: null });
    const d = await md.diffPage({ path: 'docs/p.md', oldText: '# P\n\nOne.\n\nTwo.\n', newText: '# P\n\nOne!\n\nTwo.\n' });
    expect(d).toMatchObject({ additions: 1, deletions: 1 });
    expect(d.changes).toHaveLength(1);
    expect(d.rendered.some((b) => b.change === 'mod')).toBe(true);
    expect(d.source.some((r) => r.kind === 'add')).toBe(true);
  });

  it('builds merge documents and applies resolutions', async () => {
    const md = createMarkdownWorkerApi({ code: null });
    const doc = await md.mergeDocument({
      path: 'docs/p.md',
      base: 'a\nb\nc\n',
      mine: 'a\nB1\nc\n',
      theirs: 'a\nB2\nc\n',
      mineLabel: 'mine',
      theirsLabel: 'main',
    });
    expect(doc.regions).toHaveLength(1);
    const open = await md.mergeResult(doc, {});
    expect(open.unresolved).toEqual([doc.regions[0]!.id]);
    const done = await md.mergeResult(doc, { [doc.regions[0]!.id]: { kind: 'theirs' } });
    expect(done.text).toBe('a\nB2\nc\n');
    const fromMarkers = await md.mergeDocument({ markers: { path: 'docs/p.md', text: open.text } });
    expect(fromMarkers.regions).toHaveLength(1);
  });
});
