import { describe, expect, it } from 'vitest';
import type { InlineMath, Math } from 'mdast-util-math';
import type { Nodes } from 'mdast';
import { toMarkdown } from 'mdast-util-to-markdown';
import { markdownExtensions, mathOf, parse } from '../src/index';
import { allNodes, positionProblems, show } from './helpers';

const blocks = (src: string): string =>
  parse(src)
    .mdast.children.map((n) => show(n as Nodes))
    .join(' | ');

/**
 * FR-MD-05 / IMPLEMENTATION 3.5 rule table. `GH` rows are GitHub's observed behaviour; `Q-29` rows are our
 * deliberate differences. Notation: T(text) M$(inline $…$) M$$(inline $$…$$) M$`(code variant) D(display) C(code).
 */
const RULES: readonly (readonly [rule: string, input: string, expected: string])[] = [
  // Opening: not followed by whitespace, not preceded by an alphanumeric.
  ['GH open', 'a $x^2$ b', 'T(a ) M$(x^2) T( b)'],
  ['GH open: followed by space', 'Space after $ x$ here', 'T(Space after $ x$ here)'],
  ['GH open: preceded by alphanumeric', 'a$x$ b', 'T(a$x$ b)'],
  ['GH open: preceded by unicode letter', 'é$x$ b', 'T(é$x$ b)'],
  ['GH open: after punctuation', '($x$)', 'T(() M$(x) T())'],
  ['GH open: at paragraph start', '$x$', 'M$(x)'],
  // Closing: not preceded by whitespace, not followed by an alphanumeric; the first `$` decides.
  ['GH close: preceded by space', 'before $x $ close', 'T(before $x $ close)'],
  ['GH close: cost $5 and $10', 'Inline cost $5 and $10 here.', 'T(Inline cost $5 and $10 here.)'],
  ['GH close: followed by letter', '$x$y', 'T($x$y)'],
  ['GH close: followed by digit, later math still works', '$x$1 and $y$', 'T($x$1 and ) M$(y)'],
  ['GH close: followed by unicode letter', '$x$é', 'T($x$é)'],
  ['GH close: before punctuation', '$x$-y and $x$, ok', 'M$(x) T(-y and ) M$(x) T(, ok)'],
  ['GH several on a line', 'Underscores $a_1 + b_1$ and $a_1$ text_b_ $c_2$.', 'T(Underscores ) M$(a_1 + b_1) T( and ) M$(a_1) T( text_b_ ) M$(c_2) T(.)'],
  ['GH adjacent', '$x$ $y$', 'M$(x) T( ) M$(y)'],
  ['run of another length is content', '$x$$y$', 'M$(x$$y)'],
  ['lone dollar', 'a $ b', 'T(a $ b)'],
  // Same line.
  ['GH same line', '$a\nb$ across lines', 'T($a\nb$ across lines)'],
  ['GH one per line', '$a$\n$b$', 'M$(a) T(\n) M$(b)'],
  // Escapes: `\$` is never a delimiter.
  ['GH \\$ never opens', '\\$x$ and 10$', 'T($x$ and 10$)'],
  ['GH \\$ never closes', '$a\\$ b$', 'M$(a\\$ b)'],
  ['escaped backslash before the closer', '$a\\\\$ b', 'M$(a\\\\) T( b)'],
  ['escaped dollar before an opener', '\\$$x$', 'T($) M$(x)'],
  ['Q-29 backslash escapes kept', 'A: $\\{x\\}$ and $a\\,b$', 'T(A: ) M$(\\{x\\}) T( and ) M$(a\\,b)'],
  ['lone backslash kept', 'and $a\\b$', 'T(and ) M$(a\\b)'],
  ['angle brackets are content, not HTML', 'D: $x < b > c$', 'T(D: ) M$(x < b > c)'],
  ['a tag-like run inside math stays math', '$a<b>c$', 'M$(a<b>c)'],
  ['Q-29 price (GitHub turns "$5 and $" into math)', 'Price: \\$5 and $\\$x$ end.', 'T(Price: $5 and ) M$(\\$x) T( end.)'],
  // $`…`$ code-span variant takes priority.
  ['GH $`…`$', 'and $`\\sqrt{3}`$ and', 'T(and ) M$`(\\sqrt{3}) T( and)'],
  ['GH $`…`$ keeps $ and backslashes', 'E: $`a \\$ b`$ and $`\\{x\\}`$', 'T(E: ) M$`(a \\$ b) T( and ) M$`(\\{x\\})'],
  ['$`…`$ with double backticks', '$``a`b``$', 'M$``(a`b)'],
  ['$`…`$ strips one padding space', '$` x `$', 'M$`(x)'],
  ['$`…`$ ignores flanking rules', 'a$`x`$b', 'T(a) M$`(x) T(b)'],
  ['GH $`x`y$ is a dollar and a code span', '$`x`y$', 'T($) C(x) T(y$)'],
  ['$ followed by a backtick never opens $…$', '$`x` y$', 'T($) C(x) T( y$)'],
  ['GH code span first', 'C: `$x$` in code', 'T(C: ) C($x$) T( in code)'],
  // $$ inside text is inline math with double delimiters.
  ['GH $$…$$ inline', 'Inline double $$a+b$$ in text.', 'T(Inline double ) M$$(a+b) T( in text.)'],
  ['GH $$…$$ followed by letter', '2: $$x$$y and $x$', 'T(2: $$x$$y and ) M$(x)'],
  ['two $$ in one paragraph stay inline', '$$a$$ and $$b$$', 'M$$(a) T( and ) M$$(b)'],
  ['$$$ never delimits', '$$$x$$$', 'T($$$x$$$)'],
  ['$$$$ is text', '$$$$', 'T($$$$)'],
  // A paragraph that opens and closes with $$ is display math.
  ['GH $$ paragraph (multi-line)', '$$\n\\int_0^1 f(x)\\,dx\n$$', 'D(\\int_0^1 f(x)\\,dx)'],
  ['GH $$ paragraph (one line)', '$$x = 1$$', 'D(x = 1)'],
  ['GH $$ paragraph, no flanking rules', '$$ x $$', 'D( x )'],
  ['display keeps continuation indentation', '$$\na\n  b\n$$', 'D(a\n  b)'],
  ['GH trailing text: not display', 'F: $$\na\n$$ trailing', 'T(F: $$\na\n$$ trailing)'],
  ['GH unclosed $$ is text', '$$\nunclosed', 'T($$\nunclosed)'],
  ['GH blank line ends the paragraph', '$$\nx\n\ny\n$$', 'T($$\nx) | T(y\n$$)'],
  ['GH ```math fence stays a code node', '```math\nE = mc^2\n```', 'code[math](E = mc^2)'],
  ['$$ fence-like with info is display', '$$ eq\nx\n$$', 'D( eq\nx)'],
  // Containers.
  ['GH display in a list item', '- item $y^2$\n- $$z$$', 'list{listItem{T(item ) M$(y^2)} listItem{D(z)}}'],
  ['display in a nested list paragraph', '- list\n\n  $$\n  y\n  $$', 'list{listItem{T(list) D(y)}}'],
  ['display in a blockquote', '> $$\n> x\n> $$', 'blockquote{D(x)}'],
  [
    'GFM table cell: \\| is a pipe',
    '| m | n |\n|---|---|\n| $a\\|b$ | x |',
    'table{tableRow{tableCell{T(m)} tableCell{T(n)}} tableRow{tableCell{M$(a|b)} tableCell{T(x)}}}',
  ],
  [
    'GFM table cell: an unescaped | splits cells before $`…`$ (like code spans)',
    '| m | n |\n|---|---|\n| $`c|d`$ | x |',
    'table{tableRow{tableCell{T(m)} tableCell{T(n)}} tableRow{tableCell{T($`c)} tableCell{T(d`$)} tableCell{T(x)}}}',
  ],
  // Q-29: math wins over emphasis, works in link text.
  ['Q-29 math wins over emphasis', 'B: $a*b*c*d$ and', 'T(B: ) M$(a*b*c*d) T( and)'],
  ['math inside emphasis and strong', '*$x$* and **$x$**', 'emphasis{M$(x)} T( and ) strong{M$(x)}'],
  ['Q-29 math in link text', '[$x$](https://e.com) and', 'link{M$(x)} T( and)'],
  ['math wins over a link that starts inside it', '$a [b$](c)', 'M$(a [b) T(](c))'],
  ['math before a footnote call', '$x$[^1]\n\n[^1]: fn', 'M$(x) footnoteReference | footnoteDefinition{T(fn)}'],
  ['HTML attribute is not math', '<span title="$x$">t</span>', 'html T(t) html'],
];

describe('micromark-extension-github-math rule table (FR-MD-05)', () => {
  for (const [rule, input, expected] of RULES) {
    it(`${rule}: ${JSON.stringify(input)}`, () => {
      expect(blocks(input)).toBe(expected);
      expect(positionProblems(parse(input).mdast, input.length)).toEqual([]);
    });
  }
});

describe('math node shape and positions', () => {
  it('records the delimiter form and exact content range', () => {
    const src = 'a $x$ b $$y$$ c $``z``$ d';
    const maths = allNodes(parse(src).mdast).filter((n): n is InlineMath => n.type === 'inlineMath');
    expect(maths.map((m) => [m.data?.math?.form, m.data?.math?.open, m.data?.math?.close])).toEqual([
      ['dollar', '$', '$'],
      ['double-dollar', '$$', '$$'],
      ['dollar-backtick', '$``', '``$'],
    ]);
    for (const m of maths) {
      const from = m.position!.start.offset!;
      const syntax = m.data!.math!;
      expect(src.slice(from, m.position!.end.offset!)).toBe(syntax.open + src.slice(from + syntax.inner[0], from + syntax.inner[1]) + syntax.close);
    }
    expect(src.slice(maths[0]!.position!.start.offset!, maths[0]!.position!.end.offset!)).toBe('$x$');
  });

  it('is compatible with mdast-util-math (hast data)', () => {
    const inline = parse('$x$').mdast.children[0]!;
    expect(inline.type).toBe('paragraph');
    const m = (inline as { children: InlineMath[] }).children[0]!;
    expect(m.data).toMatchObject({ hName: 'code', hProperties: { className: ['language-math', 'math-inline'] }, hChildren: [{ type: 'text', value: 'x' }] });
    const display = parse('$$\nx\n$$').mdast.children[0] as Math;
    expect(display.type).toBe('math');
    expect(display.meta).toBeNull();
    expect(display.data).toMatchObject({ hName: 'pre', math: { form: 'display', open: '$$', close: '$$' } });
    expect(display.position).toMatchObject({ start: { offset: 0, line: 1 }, end: { offset: 7, line: 3 } });
  });

  it('display math block index and mathOf', () => {
    const doc = parse('# T\n\n$$\na\n$$\n\n```math\nb\n```\n\nx $c$\n');
    expect(doc.blocks.map((b) => b.kind)).toEqual(['heading', 'math', 'math', 'paragraph']);
    const infos = allNodes(doc.mdast)
      .map((n) => mathOf(n))
      .filter((m) => m !== null);
    expect(infos.map((m) => [m.display, m.form, m.value])).toEqual([
      [true, 'display', 'a'],
      [true, 'fence', 'b'],
      [false, 'dollar', 'c'],
    ]);
  });
});

describe('printer keeps the delimiter form', () => {
  const print = (src: string): string => toMarkdown(parse(src).mdast, { extensions: markdownExtensions().toMarkdown });
  it.each([
    ['a $x$ b\n', 'a $x$ b\n'],
    ['a $$x$$ b\n', 'a $$x$$ b\n'],
    ['a $`x`$ b\n', 'a $`x`$ b\n'],
    ['a $``a`b``$ b\n', 'a $``a`b``$ b\n'],
    ['$$\nx = 1\n$$\n', '$$\nx = 1\n$$\n'],
    ['$$x = 1$$\n', '$$x = 1$$\n'],
  ])('%j', (src, out) => {
    expect(print(src)).toBe(out);
  });

  it('falls back to $`…`$ when $…$ would not read back', () => {
    const tree = parse('a $x$ b').mdast;
    const m = (tree.children[0] as { children: InlineMath[] }).children[1]!;
    m.value = ' padded $ value';
    delete m.data!.math;
    const out = toMarkdown(tree, { extensions: markdownExtensions().toMarkdown });
    expect(out).toBe('a $`  padded $ value `$ b\n');
    const back = allNodes(parse(out).mdast).find((n) => n.type === 'inlineMath') as InlineMath;
    expect(back.value).toBe(' padded $ value');
  });
});
