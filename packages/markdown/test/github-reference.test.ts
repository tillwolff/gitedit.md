import { describe, expect, it } from 'vitest';
import type { Nodes } from 'mdast';
import { buildSourceMap, detectRawSyntax, mathOf, parse } from '../src/index';
import { allNodes } from './helpers';

/**
 * The spike's reference page (`<scratchpad>/render/tricky.md`) and what GitHub rendered for it
 * (`github-gfm.html`, 2026-09-29). Each expectation below is one observation from GitHub's HTML.
 */
const TRICKY = [
  '# Math',
  '',
  'Inline $x^2$ and $`\\sqrt{3}`$ and cost $5 and $10 here.',
  '',
  'Space after $ x$ and before $x $ close.',
  '',
  'Underscores $a_1 + b_1$ and $a_1$ text_b_ $c_2$.',
  '',
  'Price: \\$5 and $\\$x$ end.',
  '',
  '$$',
  '\\int_0^1 f(x)\\,dx',
  '$$',
  '',
  'Inline double $$a+b$$ in text.',
  '',
  '```math',
  'E = mc^2',
  '```',
  '',
  '# Alerts',
  '',
  '> [!NOTE]',
  '> Useful information.',
  '',
  '> [!WARNING]',
  '> Careful.',
  '',
  '> [!note]',
  '> lowercase',
  '',
  '# Footnotes',
  '',
  'Text with note[^1] and another[^big].',
  '',
  '[^1]: The note.',
  '[^big]: Big note.',
  '',
  '# Heading `code` & Ünïcode!',
  '## Heading `code` & Ünïcode!',
  '',
  '# Emoji :tada: :+1: :not_an_emoji:',
  '',
  '- [ ] task',
  '- [x] done',
  '',
  'www.example.com and https://example.com and foo@bar.com',
  '',
  '| a | b |',
  '|---|:-:|',
  '| `x\\|y` | ~~del~~ |',
  '',
  '<details><summary>Sum</summary>',
  '',
  'Body **bold**',
  '',
  '</details>',
  '',
  '<kbd>Ctrl</kbd> H<sub>2</sub>O x<sup>2</sup> <img src="a.png" width="100" height="50" onerror="alert(1)" style="color:red">',
  '',
  '<picture><source media="(prefers-color-scheme: dark)" srcset="d.png"><img src="l.png" alt="x"></picture>',
  '',
  '!!! note "MkDocs"',
  '    admonition body',
  '',
  ':::tip',
  'Docusaurus directive',
  ':::',
  '',
  '{{< hugo shortcode >}}',
  '',
  '```mermaid',
  'graph TD; A-->B',
  '```',
  '',
].join('\n');

describe('GitHub reference page (tricky.md)', () => {
  const doc = parse(TRICKY);
  const maths = allNodes(doc.mdast)
    .map((n) => mathOf(n as Nodes))
    .filter((m) => m !== null);

  it('math: the expressions GitHub renders (plus our Q-29 difference)', () => {
    expect(maths.map((m) => [m.display, m.value])).toEqual([
      [false, 'x^2'],
      [false, '\\sqrt{3}'],
      [false, 'a_1 + b_1'],
      [false, 'a_1'],
      [false, 'c_2'],
      // GitHub renders "$5 and $" here (it drops the escapes first); we keep `\$` as a literal dollar (Q-29).
      [false, '\\$x'],
      [true, '\\int_0^1 f(x)\\,dx'],
      [false, 'a+b'],
      [true, 'E = mc^2'],
    ]);
  });

  it('alerts, footnotes, task list, autolinks, tables', () => {
    expect(doc.blocks.filter((b) => b.kind === 'alert').map((b) => b.alertType)).toEqual(['NOTE', 'WARNING', 'NOTE']);
    const map = buildSourceMap(doc);
    expect(map.footnotes.map((f) => [f.label, f.definition])).toEqual([
      ['1', false],
      ['big', false],
      ['1', true],
      ['big', true],
    ]);
    expect(map.links.filter((l) => l.kind === 'literal').map((l) => l.decodedDest)).toEqual([
      'http://www.example.com',
      'https://example.com',
      'mailto:foo@bar.com',
    ]);
    expect(map.links.filter((l) => l.kind === 'html').map((l) => [l.htmlAttribute, l.dest])).toEqual([
      ['src', 'a.png'],
      ['srcset', 'd.png'],
      ['src', 'l.png'],
    ]);
    const table = doc.blocks.find((b) => b.kind === 'table')!;
    const code = allNodes(table.node as Nodes).find((n) => n.type === 'inlineCode');
    expect(code && 'value' in code ? code.value : null).toBe('x|y');
  });

  it('heading anchors match GitHub (user-content- prefix added by render)', () => {
    expect(buildSourceMap(doc).headings.map((h) => h.slug)).toEqual([
      'math',
      'alerts',
      'footnotes',
      'heading-code--ünïcode',
      'heading-code--ünïcode-1',
      'emoji-tada-1-not_an_emoji',
    ]);
  });

  it('unknown dialects stay literal paragraphs (like GitHub) and are marked raw', () => {
    const raw = detectRawSyntax(doc).map((r) => [r.detector, TRICKY.slice(r.range.from, r.range.to)]);
    expect(raw).toEqual([
      ['mkdocs-admonition', '!!! note "MkDocs"\n    admonition body'],
      ['docusaurus-directive', ':::tip\nDocusaurus directive\n:::'],
      ['hugo-shortcode', '{{< hugo shortcode >}}'],
    ]);
    for (const r of detectRawSyntax(doc)) {
      const block = doc.blocks.find((b) => b.range.from === r.range.from)!;
      expect(block.kind).toBe('paragraph');
    }
    expect(doc.blocks.find((b) => b.kind === 'mermaid')?.lang).toBe('mermaid');
  });
});
