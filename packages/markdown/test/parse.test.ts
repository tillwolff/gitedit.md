import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { notImplemented } from '@gitedit/platform';
import { PARSER_VERSION, markdownExtensions, markdownExtensionsFor, normalizeLabel, parse } from '../src/index';
import { positionProblems } from './helpers';

const DEPLOY = [
  '---',
  'title: Deploy to production',
  'description: Ship a release from main to production.',
  'owner: "@platform-team"',
  'status: published',
  'last_reviewed: 2026-09-12',
  'tags: [deploy, operations]',
  '---',
  '',
  '# Deploy to production',
  '',
  'This guide walks through shipping a release of the platform, from a',
  'merged pull request to production. It takes about 20 minutes and',
  'needs the `deployer` role.',
  '',
  '> [!WARNING]',
  '> Deploys are frozen on Fridays after 14:00 UTC. Use the',
  '> [hotfix process](../runbooks/incident-response.md) instead.',
  '',
  '## Pipeline',
  '',
  '```mermaid',
  'flowchart LR',
  '  merge[Merge to main] --> build[Build & test]',
  '```',
  '',
  '| Service | Owner |',
  '| --- | --- |',
  '| api | @platform-team |',
  '',
  '$$',
  'x = y',
  '$$',
  '',
  '- [ ] task',
  '',
].join('\n');

describe('parse', () => {
  it('parses front matter, blocks and kinds', () => {
    const doc = parse(DEPLOY);
    expect(doc.parserVersion).toBe(PARSER_VERSION);
    expect(doc.text).toBe(DEPLOY);
    expect(doc.frontMatter?.data).toMatchObject({
      title: 'Deploy to production',
      owner: '@platform-team',
      tags: ['deploy', 'operations'],
      last_reviewed: '2026-09-12',
    });
    expect(DEPLOY.slice(doc.frontMatter!.range.from, doc.frontMatter!.range.to).startsWith('---\ntitle')).toBe(true);
    expect(DEPLOY.slice(doc.frontMatter!.valueRange.from, doc.frontMatter!.valueRange.to)).toBe(doc.frontMatter!.raw);
    expect(doc.blocks.map((b) => b.kind)).toEqual(['frontmatter', 'heading', 'paragraph', 'alert', 'heading', 'mermaid', 'table', 'math', 'list']);
    const alert = doc.blocks.find((b) => b.kind === 'alert');
    expect(alert?.alertType).toBe('WARNING');
    const h1 = doc.blocks[1]!;
    expect(DEPLOY.slice(h1.range.from, h1.range.to)).toBe('# Deploy to production');
    expect(h1.depth).toBe(1);
  });

  it('reports invalid YAML without throwing', () => {
    const doc = parse('---\ntitle: [unclosed\n---\n\n# Hi\n');
    expect(doc.frontMatter?.data).toBeNull();
    expect(doc.frontMatter?.error?.message).toBeTruthy();
    expect(doc.diagnostics[0]?.code).toBe('frontmatter-invalid-yaml');
  });

  it('keeps offsets in UTF-16 units of the canonical text', () => {
    const text = '# 😀 Emoji\n\nPara';
    const doc = parse(text);
    expect(text.slice(doc.blocks[1]!.range.from, doc.blocks[1]!.range.to)).toBe('Para');
  });

  it('never throws on arbitrary input (property)', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('#', ' ', '\n', '-', '*', '`', '$', '>', '[', ']', '(', ')', '|', 'a', '!', ':', '<', '/'), maxLength: 200 }),
        (s) => {
          const doc = parse(s);
          for (const b of doc.blocks) expect(b.range.from <= b.range.to && b.range.to <= s.length).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('never throws for a task marker after an empty list item, and keeps its text (development builds assert)', () => {
    // micromark marks the paragraph after `-\n` as "first content of the list item" although the item is closed;
    // mdast-util-gfm-task-list-item then asserts (development) or drops `[ ]` and sets `checked` on the root.
    for (const src of ['-\n[ ] task', '-\n[x] task\n- b', '> -\n> [ ] t']) {
      const doc = parse(src);
      expect((doc.mdast as { checked?: unknown }).checked).toBeUndefined();
      const para = JSON.stringify(doc.mdast, (k, v) => (k === 'position' ? undefined : v));
      expect(para).toContain(src.includes('[x]') ? '"[x] task"' : src.startsWith('>') ? '"[ ] t"' : '"[ ] task"');
    }
    // GitHub: `-\n  [ ] task` (indented) is a task item
    const indented = parse('-\n  [ ] task').mdast.children[0] as { children: { checked: boolean | null }[] };
    expect(indented.children[0]!.checked).toBe(false);
    // a task marker that is not the first content of its list item is text
    const later = parse('- a\n\n  -\n  [ ] t').mdast.children[0] as { children: { checked: boolean | null }[] };
    expect(later.children[0]!.checked).toBeNull();
  });

  it('normalizes labels like CommonMark', () => {
    expect(normalizeLabel('  Foo   Bar ')).toBe('FOO BAR');
  });

  it('keeps the platform stub helper working', () => {
    expect(() => notImplemented('x')).toThrow('x is not implemented yet.');
  });

  it('normalizes overlapping definition positions (setext heading after a definition)', () => {
    const src = '[foo]: /url\nbar\n===\n[foo]\n';
    const doc = parse(src);
    expect(positionProblems(doc.mdast, src.length)).toEqual([]);
    expect(doc.blocks.map((b) => [b.kind, src.slice(b.range.from, b.range.to)])).toEqual([
      ['definition', '[foo]: /url'],
      ['heading', 'bar\n==='],
      ['paragraph', '[foo]'],
    ]);
  });

  it('a leading `---` thematic break without front matter does not disable lists and quotes (upstream quirk)', () => {
    const src = '---\n\n1. one\n2. two\n\n> quote\n';
    expect(parse(src).blocks.map((b) => b.kind)).toEqual(['thematicBreak', 'list', 'blockquote']);
    const withFm = '---\na: 1\n---\n\n1. one\n';
    expect(parse(withFm).blocks.map((b) => b.kind)).toEqual(['frontmatter', 'list']);
    expect(markdownExtensionsFor(src).micromark.length).toBe(markdownExtensions().micromark.length - 1);
    expect(markdownExtensionsFor(withFm)).toBe(markdownExtensions());
  });

  it('recovers positions of literal autolinks created by the GFM transform', () => {
    for (const src of ['_foo@bar.com_', '<foo\\+@bar.example.com>', 'mail *a.b@c.de* now']) {
      expect(positionProblems(parse(src).mdast, src.length)).toEqual([]);
    }
    const src = '_foo@bar.com_';
    const link = (parse(src).mdast.children[0] as any).children[0].children[0];
    expect(link.type).toBe('link');
    expect(src.slice(link.position.start.offset, link.position.end.offset)).toBe('foo@bar.com');
  });

  it('classifies only top-level blockquotes as alerts (GitHub)', () => {
    const doc = parse('> [!TIP]\n> Top\n\n- item\n\n  > [!NOTE]\n  > nested\n\n> [!NOTE]\n\n> \\[!NOTE]\n> escaped\n');
    expect(doc.blocks.map((b) => b.alertType ?? b.kind)).toEqual(['TIP', 'list', 'blockquote', 'blockquote']);
  });

  it('runs raw-syntax detectors without changing block kinds', () => {
    const src = ':::tip\nDocusaurus\n:::\n\n<!-- note -->\n\ntext\n';
    const doc = parse(src);
    expect(doc.blocks.map((b) => [b.kind, b.rawDetector])).toEqual([
      ['paragraph', 'docusaurus-directive'],
      ['html', 'html-comment'],
      ['paragraph', undefined],
    ]);
    expect(doc.raw?.map((r) => r.detector)).toEqual(['docusaurus-directive', 'html-comment']);
    expect(parse(src, { rawSyntax: 'none' }).raw).toBeUndefined();
    expect(parse(src, { rawSyntax: ['mkdocs'] }).raw?.map((r) => r.detector)).toEqual(['html-comment']);
  });
});
