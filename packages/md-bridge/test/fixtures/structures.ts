/** A page dense in containers: nested and loose lists, task lists, quotes, alerts, tables, code, footnotes. */
export const STRUCTURES = `# Release checklist

Intro paragraph with **bold**, _em_, \`code\`, a [link](https://example.com "Title") and an image ![logo](logo.png).
It continues on a second line with an entity &amp; and an escape \\* here.

- First item
- Second item with a nested list:
  - nested one
  - nested *two*
- Third item

1. Step one
2. Step two

   A second paragraph in a loose item.

3. Step three

- [ ] open task
- [x] closed task

> A quote with two lines
> and a second paragraph:
>
> - a list in a quote
> - with two items

> [!WARNING]
> Deploys are frozen on Fridays.
> Use the [hotfix process](../runbooks/incident.md) instead.

| Service | Owner | Notes |
| --- | :---: | ---: |
| api | @platform | runs in \`eu-1\` |
| web | @frontend | |

\`\`\`ts
const x = 1;
console.log(x);
\`\`\`

Setext heading
--------------

Paragraph with a footnote.[^note] And a reference link to [the docs][docs].

***

<div align="center">
  <img src="logo.png" width="120">
</div>

[docs]: https://docs.example.com
[^note]: The footnote body.
`;

/** Small pages that exercise edge cases of the printer. */
export const SMALL: readonly string[] = [
  'one paragraph\n',
  '',
  '\n\n',
  '# Title\n\ntext\n',
  '* a\n* b\n\n\n* c\n',
  '> quote\n> more\n',
  '- a\n\n  b\n- c\n',
  'a  \nb\\\nc\n',
  '| a | b |\n|---|---|\n| 1 | 2 |\n',
  '```\ncode\n```\n',
  'text with `code` and *em* and **strong** and ~~del~~ and <kbd>x</kbd>\n',
  '1) one\n2) two\n',
  '---\ntitle: x\n---\n\n# Hi\n',
  'para\n- list right after\n',
  '<details>\n<summary>More</summary>\n\nHidden *text*.\n\n</details>\n',
  '$$\nx^2\n$$\n\nInline $y$ math.\n',
];
