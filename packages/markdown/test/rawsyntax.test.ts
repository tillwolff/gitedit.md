import { describe, expect, it } from 'vitest';
import { RAW_SYNTAX_PROFILES, detectRawSyntax, parse, resolveRawSyntaxDetectors, type RawSyntaxDetector } from '../src/index';

const raw = (src: string, detectors: Parameters<typeof detectRawSyntax>[1] = 'all'): [string, string, string][] =>
  detectRawSyntax(parse(src, { rawSyntax: 'none' }), detectors).map((r) => [r.detector, r.scope, src.slice(r.range.from, r.range.to)]);

describe('raw-syntax detectors (FR-MD-11, FR-EDIT-14, Q-10)', () => {
  it('MkDocs admonitions and collapsibles, with indented bodies across blank lines', () => {
    const src = '!!! note "MkDocs"\n    admonition body\n\n!!! warning\n\n    body para\n\n    more\n\nafter\n\n???+ tip "Open"\n    details\n';
    expect(raw(src)).toEqual([
      ['mkdocs-admonition', 'block', '!!! note "MkDocs"\n    admonition body'],
      ['mkdocs-admonition', 'block', '!!! warning\n\n    body para\n\n    more'],
      ['mkdocs-admonition', 'block', '???+ tip "Open"\n    details'],
    ]);
  });

  it('Docusaurus directives: nesting by fence length, code fences skipped, unclosed openers', () => {
    const src = ':::tip\nDocusaurus directive\n:::\n\n::::tabs\n:::tab A\nx\n:::\n::::\n\n:::note[Title]\n\n```\n:::\n```\n\n:::\n\n:::caution\nunclosed\n';
    expect(raw(src)).toEqual([
      ['docusaurus-directive', 'block', ':::tip\nDocusaurus directive\n:::'],
      ['docusaurus-directive', 'block', '::::tabs\n:::tab A\nx\n:::\n::::'],
      ['docusaurus-directive', 'block', ':::note[Title]\n\n```\n:::\n```\n\n:::'],
      ['docusaurus-directive', 'block', ':::caution\nunclosed'],
    ]);
  });

  it('Hugo shortcodes: whole paragraphs are blocks, others inline atoms', () => {
    const src = '{{< hugo shortcode >}}\n\nSee {{< ref "x.md" >}} and {{% notice info %}} here.\n\n{{<figure src="a.png">}}\n\n`{{< not >}}`\n';
    expect(raw(src, ['hugo-shortcode'])).toEqual([
      ['hugo-shortcode', 'block', '{{< hugo shortcode >}}'],
      ['hugo-shortcode', 'inline', '{{< ref "x.md" >}}'],
      ['hugo-shortcode', 'inline', '{{% notice info %}}'],
      ['hugo-shortcode', 'block', '{{<figure src="a.png">}}'],
    ]);
  });

  it('Liquid tags, output and verbatim pairs', () => {
    const src =
      '{% include note.html %}\n\nTitle: {{ page.title }} and {%- if x -%}yes{% endif %}\n\n{% raw %}\n\n{{ not markdown }}\n\n{% endraw %}\n\n`{{ code }}`\n';
    expect(raw(src, ['liquid'])).toEqual([
      ['liquid', 'block', '{% include note.html %}'],
      ['liquid', 'inline', '{{ page.title }}'],
      ['liquid', 'inline', '{%- if x -%}'],
      ['liquid', 'inline', '{% endif %}'],
      ['liquid', 'block', '{% raw %}\n\n{{ not markdown }}\n\n{% endraw %}'],
    ]);
  });

  it('MDX: ESM paragraphs and JSX blocks spanning Markdown', () => {
    const src =
      'import Tabs from \'@theme/Tabs\';\nexport const x = 1;\n\n<Tabs>\n<Tab value="a">\n\nMarkdown **inside**\n\n</Tab>\n</Tabs>\n\n<Note />\n\nimport the data first.\n';
    expect(raw(src, ['mdx'])).toEqual([
      ['mdx', 'block', "import Tabs from '@theme/Tabs';\nexport const x = 1;"],
      ['mdx', 'block', '<Tabs>\n<Tab value="a">\n\nMarkdown **inside**\n\n</Tab>\n</Tabs>'],
      ['mdx', 'block', '<Note />'],
    ]);
  });

  it('wiki links and HTML comments', () => {
    const src =
      'See [[Page]] and [[Page|label]] and ![[img.png]].\n\n<!-- block comment -->\n\na <!-- inline --> b\n\n<div><!-- not top-level comment --></div>\n';
    expect(raw(src, ['wiki-link', 'html-comment'])).toEqual([
      ['wiki-link', 'inline', '[[Page]]'],
      ['wiki-link', 'inline', '[[Page|label]]'],
      ['wiki-link', 'inline', '![[img.png]]'],
      ['html-comment', 'block', '<!-- block comment -->'],
      ['html-comment', 'inline', '<!-- inline -->'],
    ]);
  });

  it('DocFX extensions', () => {
    const src =
      '> [!div class="nextstepaction"]\n> [Next](x.md)\n\n[!INCLUDE [title](../includes/x.md)]\n\nText [!code-csharp[Main](Program.cs)] and [!VIDEO https://v.example/1].\n\n:::image type="content" source="a.png" alt-text="x":::\n\n:::zone pivot="a"\n\nZoned text\n\n::: zone-end\n\n> [!NOTE]\n> GitHub alert, not raw\n';
    expect(raw(src, ['docfx'])).toEqual([
      ['docfx', 'block', '> [!div class="nextstepaction"]\n> [Next](x.md)'],
      ['docfx', 'block', '[!INCLUDE [title](../includes/x.md)]'],
      ['docfx', 'inline', '[!code-csharp[Main](Program.cs)]'],
      ['docfx', 'inline', '[!VIDEO https://v.example/1]'],
      ['docfx', 'block', ':::image type="content" source="a.png" alt-text="x":::'],
      ['docfx', 'block', ':::zone pivot="a"\n\nZoned text\n\n::: zone-end'],
    ]);
  });

  it('never scans code or math, and widens inline ranges over cut inline nodes', () => {
    expect(raw('```\n!!! note\n{{< x >}}\n```\n\n    {% raw %}\n\n$a {{ b }}$\n')).toEqual([]);
    const src = 'x *a {{< y* >}} z\n';
    expect(raw(src, ['hugo-shortcode'])).toEqual([['hugo-shortcode', 'inline', '*a {{< y* >}}']]);
    const inLink = '[a {{< y >}} b](c.md) z\n';
    expect(raw(inLink, ['hugo-shortcode'])).toEqual([['hugo-shortcode', 'inline', '{{< y >}}']]);
  });

  it('merges overlaps: the outer range wins', () => {
    const src = ':::note\nSee [[Page]] {{< x >}}\n:::\n';
    expect(raw(src)).toEqual([['docusaurus-directive', 'block', ':::note\nSee [[Page]] {{< x >}}\n:::']]);
  });

  it('profiles and custom detectors (FR-MD-12)', () => {
    expect(resolveRawSyntaxDetectors(['hugo']).map((d) => d.id)).toEqual(['hugo-shortcode', 'html-comment']);
    expect(resolveRawSyntaxDetectors(['docusaurus', 'wiki-link', 'unknown']).map((d) => d.id)).toEqual([
      'docusaurus-directive',
      'mdx',
      'html-comment',
      'wiki-link',
    ]);
    expect(resolveRawSyntaxDetectors('none')).toEqual([]);
    expect(Object.keys(RAW_SYNTAX_PROFILES)).toEqual(expect.arrayContaining(['mkdocs', 'docusaurus', 'hugo', 'jekyll', 'docfx']));
    const custom: RawSyntaxDetector = {
      id: 'plantuml',
      label: 'PlantUML',
      detect: (doc) =>
        doc.text.startsWith('@startuml')
          ? [{ detector: 'plantuml', scope: 'block', range: { from: 0, to: doc.text.indexOf('@enduml') + 7 }, label: 'PlantUML' }]
          : [],
    };
    const failing: RawSyntaxDetector = {
      id: 'boom',
      label: 'Boom',
      detect: () => {
        throw new Error('boom');
      },
    };
    expect(raw('@startuml\nA -> B\n@enduml\n', [custom, failing])).toEqual([['plantuml', 'block', '@startuml\nA -> B\n@enduml']]);
  });

  it('is linear: 5,000 mixed blocks in well under a second', () => {
    const unit = [
      '!!! note\n    body\n',
      ':::tip\nx\n:::\n',
      'a {{< x >}} b {{ y }} [[w]] <!-- c -->\n',
      '```\n{{ code }}\n```\n',
      ':::open\n',
      'plain text\n',
    ];
    const src = Array.from({ length: 5000 }, (_, i) => unit[i % unit.length]).join('\n');
    const doc = parse(src, { rawSyntax: 'none' });
    const t0 = performance.now();
    const ranges = detectRawSyntax(doc);
    const ms = performance.now() - t0;
    expect(ranges.length).toBeGreaterThan(3000);
    expect(ms).toBeLessThan(1000);
  });
});
