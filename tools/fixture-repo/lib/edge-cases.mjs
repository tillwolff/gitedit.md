// Structural and file-format edge cases, grouped under docs/style-guide/ so the rest of the
// tree matches the PageTree board. Disable with --no-edge-cases.

import { F, md, encodeText } from './util.mjs';
import { headingLevelsPng } from './assets.mjs';

const CAFE = 'café.md'; // NFC "café.md"

const index = md`
  ---
  title: Style guide
  description: How we write and structure the platform docs.
  owner: "@docs-guild"
  status: draft
  tags: [docs, meta]
  ---

  # Style guide

  How we write the platform docs. This section is still a draft.

  - [Writing pages](writing.md): headings, lists and images.
  - [Links](links.md): how to link pages, headings and assets.
  - [Examples](examples/README.md): syntax that needs special care.
  - [Templates](templates/README.md): starting points for new pages.

  ## File format

  Pages are UTF-8 Markdown. Keep each file's line endings, byte order mark
  and final newline as they are:

  - [Line endings](line-endings.md) (this one uses CRLF)
  - [Encoding](encoding.md) (this one starts with a byte order mark)
  - [Final newline](final-newline.md) (this one has none)
  - [Mixed line endings](mixed-line-endings.md)
`;

// Azure DevOps Wiki format: one name per line, no .md extension. "examples" names both
// examples.md and the examples/ folder. writing.assets is not listed (appended alphabetically).
const order = ['writing', 'links', 'examples', 'templates', 'line-endings', 'encoding', 'final-newline', 'mixed-line-endings']
  .join('\n')
  .concat('\n');

const writing = md`
  ---
  title: Writing pages
  description: Headings, lists, emphasis and images.
  owner: "@docs-guild"
  status: published
  tags: [docs]
  ---

  # Writing pages

  ## Headings

  Use one H1 per page, then H2 and H3. Do not skip levels.

  ![Heading levels](writing.assets/heading-levels.png)

  ## Emphasis

  Use _underscores_ for emphasis and **double asterisks** for strong text.
  ~~Strikethrough~~ marks something that no longer applies.

  ## Lists

  - Use \`-\` for bullets.
  - Use \`1.\` for steps.
    - Nest with two spaces.

  ## Images

  Put images next to the page in \`<page>.assets/\`. Always write alt text.
  This image has none, so the checker warns about it:

  ![](writing.assets/heading-levels.png)

  ## Keyboard keys

  Press <kbd>Ctrl</kbd> + <kbd>S</kbd> to save.
`;

const links = md`
  ---
  title: Links
  description: Every kind of link the docs use, including some broken ones on purpose.
  owner: "@docs-guild"
  status: published
  tags: [docs]
  ---

  # Links

  ## Relative links

  - Page in the same folder: [Writing pages](writing.md)
  - Page in another folder: [Deploy to production](../guides/deploy.md)
  - Heading in another page: [Deploy steps](../guides/deploy.md#deploy-steps)
  - Folder page: [Runbooks](../runbooks/README.md)
  - Folder page by folder: [Architecture](../architecture/)
  - Plain folder: [guides](../guides/)
  - Heading on this page: [Broken links](#broken-links)
  - Angle brackets: [Page with spaces](<examples/page with spaces.md>)
  - Encoded spaces: [Page with spaces](examples/page%20with%20spaces.md)
  - Non-ASCII file name: [Café](examples/${CAFE})
  - Reference style: [Glossary][glossary]
  - Image: ![Heading levels](writing.assets/heading-levels.png)
  - Diagram: ![Architecture overview](../architecture/diagrams/overview.drawio.svg)

  ## Broken links

  These links are broken on purpose, so the link checker has something to report.

  - Missing page: [Onboarding](../guides/onboarding.md)
  - Missing heading: [Rollback plan](../guides/deploy.md#rollback-plan)
  - Missing heading on this page: [Nowhere](#no-such-heading)
  - Missing image: ![Old logo](writing.assets/logo-2019.png)
  - Wrong case, works on Windows and macOS but not on GitHub: [Glossary](../Glossary.md)

  ## External links

  - [CommonMark spec](https://spec.commonmark.org/0.31.2/)
  - <https://gitedit.md>

  [glossary]: ../glossary.md "Glossary"
`;

const examplesPage = md`
  ---
  title: Examples overview
  description: A page that sits next to a folder with the same name.
  owner: "@docs-guild"
  status: published
  ---

  # Examples overview

  This file is \`examples.md\`, and there is also an \`examples/\` folder with
  its own \`README.md\`. Merge them into one folder page, or rename one.
`;

const examplesReadme = md`
  ---
  title: Examples
  description: Syntax that needs special care.
  owner: "@docs-guild"
  status: published
  ---

  # Examples

  - [Raw syntax](raw-syntax.md) from other docs tools.
  - [Diagrams and math](diagrams-and-math.md).
  - [A page with spaces in its name](<page with spaces.md>).
  - [Café](${CAFE}), a page with a non-ASCII file name.
`;

const rawSyntax = md`
  ---
  title: Raw syntax
  description: Syntax from other docs tools that must survive a save untouched.
  owner: "@docs-guild"
  status: published
  ---

  # Raw syntax

  ## MkDocs admonition

  !!! warning "Old API"
      The v1 API is switched off on 2026-12-31.

  ## Docusaurus directive

  :::tip[Pro tip]
  Use \`pnpm dlx\` to try a tool without installing it.
  :::

  ## Hugo shortcode

  {{< figure src="../writing.assets/heading-levels.png" title="Heading levels" >}}

  ## HTML

  <details>
  <summary>Show the full error</summary>

  ${F}text
  Error: connect ECONNREFUSED 127.0.0.1:5432
  ${F}

  </details>

  Water is H<sub>2</sub>O and 2<sup>10</sup> is 1024. :rocket: :tada:

  <div align="center">
    <img src="../writing.assets/heading-levels.png" width="96" alt="Heading levels">
  </div>

  The sanitizer must drop this script:

  <script>document.title = "unsafe";</script>
`;

const diagramsAndMath = md`
  ---
  title: Diagrams and math
  description: Mermaid, math and draw.io on one page.
  owner: "@docs-guild"
  status: published
  ---

  # Diagrams and math

  ## Sequence diagram

  ${F}mermaid
  sequenceDiagram
    participant W as Web client
    participant A as API
    W->>A: POST /deploys
    A-->>W: 202 Accepted
  ${F}

  ## Broken diagram

  This diagram has a syntax error on purpose:

  ${F}mermaid
  flowchart LR
    a -->
  ${F}

  ## Math

  Inline math: $e^{i\pi} + 1 = 0$.

  $$
  \sum_{k=1}^{n} k = \frac{n(n+1)}{2}
  $$

  ${F}math
  \sigma = \sqrt{\frac{1}{N}\sum_{i=1}^{N}(x_i - \mu)^2}
  ${F}

  A boxed formula, as on GitHub: $\bbox[2px]{x + 1}$.

  ## draw.io

  ![Architecture overview](../../architecture/diagrams/overview.drawio.svg)
`;

const pageWithSpaces = md`
  This page has no front matter and no heading, so its title comes from the
  file name. Links to it need \`%20\` or angle brackets.
`;

const cafe = md`
  ---
  title: Café
  description: A page with a non-ASCII file name.
  ---

  # Café

  Le café est prêt. Zürich, Kraków, São Paulo, 東京.
`;

const templatesReadme = md`
  ---
  title: Templates
  description: Starting points for new pages.
  owner: "@docs-guild"
  status: published
  ---

  # Templates

  New pages can start from a template in \`.gitedit/templates/\`. This
  folder has both a \`README.md\` and an \`index.md\`: \`README.md\` wins.

  - [How-to template](how-to.md)
`;

const templatesIndex = md`
  ---
  title: Templates (index.md)
  description: Loses against README.md in the same folder.
  ---

  # Templates (index.md)

  If this shows as the folder page, index.md won over README.md.
`;

const howTo = md`
  ---
  title: How-to template
  description: A template for step-by-step guides.
  owner: "@docs-guild"
  status: published
  ---

  # How-to template

  ## Before you start

  List what the reader needs.

  ## Steps

  1. First step.
  2. Second step.

  ## Check the result

  Say how the reader knows it worked.
`;

const lineEndings = md`
  ---
  title: Line endings
  description: This file uses CRLF line endings.
  owner: "@docs-guild"
  status: published
  ---

  # Line endings

  This file was written on Windows and uses CRLF line endings. Editing it
  must keep CRLF on every line, including new ones.

  1. First line
  2. Second line
`;

const encoding = md`
  ---
  title: Encoding
  description: This file starts with a UTF-8 byte order mark.
  owner: "@docs-guild"
  status: published
  ---

  # Encoding

  This file starts with a UTF-8 byte order mark (BOM). Saving it must keep
  the BOM.

  Non-ASCII text: Grüße aus Zürich · naïve café · Ελληνικά · 日本語 · 🚀
`;

const finalNewline = md`
  ---
  title: Final newline
  description: This file does not end with a newline.
  owner: "@docs-guild"
  status: published
  ---

  # Final newline

  This file has no newline after its last line. Saving it without edits
  must not add one.
`;

// Front matter and heading with LF, body paragraphs with CRLF, last line LF.
const mixed = Buffer.from(
  [
    '---\n',
    'title: Mixed line endings\n',
    'description: Some lines end with LF, others with CRLF.\n',
    'owner: "@docs-guild"\n',
    'status: published\n',
    '---\n',
    '\n',
    '# Mixed line endings\n',
    '\r\n',
    'These lines end with CRLF. An edit in one paragraph must not change\r\n',
    'the line endings of the others.\r\n',
    '\r\n',
    'This line ends with LF again.\n',
  ].join(''),
  'utf8',
);

const draftsChecklist = md`
  ---
  title: Release checklist
  status: draft
  ---

  # Release checklist

  A scratch page. \`docs/_drafts/**\` is excluded in \`.gitedit/config.yml\`,
  so it is not part of the wiki.
`;

/** Committed files (path -> Buffer). */
export function edgeCaseFiles() {
  const t = (s, o) => encodeText(s, o);
  return new Map([
    ['docs/style-guide/index.md', t(index)],
    ['docs/style-guide/.order', t(order)],
    ['docs/style-guide/writing.md', t(writing)],
    ['docs/style-guide/writing.assets/heading-levels.png', headingLevelsPng()],
    ['docs/style-guide/links.md', t(links)],
    ['docs/style-guide/examples.md', t(examplesPage)],
    ['docs/style-guide/examples/README.md', t(examplesReadme)],
    ['docs/style-guide/examples/raw-syntax.md', t(rawSyntax)],
    ['docs/style-guide/examples/diagrams-and-math.md', t(diagramsAndMath)],
    ['docs/style-guide/examples/page with spaces.md', t(pageWithSpaces)],
    [`docs/style-guide/examples/${CAFE}`, t(cafe)],
    ['docs/style-guide/templates/README.md', t(templatesReadme)],
    ['docs/style-guide/templates/index.md', t(templatesIndex)],
    ['docs/style-guide/templates/how-to.md', t(howTo)],
    ['docs/style-guide/line-endings.md', t(lineEndings, { eol: 'crlf' })],
    ['docs/style-guide/encoding.md', t(encoding, { bom: true })],
    ['docs/style-guide/final-newline.md', t(finalNewline, { finalNewline: false })],
    ['docs/style-guide/mixed-line-endings.md', mixed],
    ['docs/_drafts/release-checklist.md', t(draftsChecklist)],
  ]);
}

/** Working-tree only: ignored by `*.local.md` in .gitignore. */
export function ignoredFiles() {
  return new Map([
    [
      'docs/notes.local.md',
      encodeText(md`
        # My local notes

        This file matches \`*.local.md\` in \`.gitignore\`, so it never shows up in the tree.
      `),
    ],
  ]);
}

/** Descriptions for the manifest. */
export const EDGE_CASES = {
  folderPageViaIndex: 'docs/style-guide/index.md',
  readmeAndIndex: { folder: 'docs/style-guide/templates/', wins: 'README.md', loses: 'index.md' },
  pageNextToFolder: { page: 'docs/style-guide/examples.md', folderPage: 'docs/style-guide/examples/README.md' },
  plainFolders: ['docs/guides/', 'docs/adr/'],
  orderFile: {
    path: 'docs/style-guide/.order',
    entries: ['writing', 'links', 'examples', 'templates', 'line-endings', 'encoding', 'final-newline', 'mixed-line-endings'],
  },
  crlf: ['docs/style-guide/line-endings.md', 'docs/adr/0001-record-architecture-decisions.md'],
  bom: ['docs/style-guide/encoding.md', 'docs/architecture/web-client.md'],
  noFinalNewline: ['docs/style-guide/final-newline.md', 'docs/guides/testing.md'],
  mixedEol: ['docs/style-guide/mixed-line-endings.md'],
  titleFromH1: ['docs/architecture/backend.md'],
  titleFromFileName: ['docs/style-guide/examples/page with spaces.md'],
  nonAsciiFileName: [`docs/style-guide/examples/${CAFE}`],
  fileNameWithSpaces: ['docs/style-guide/examples/page with spaces.md'],
  rawSyntax: ['docs/style-guide/examples/raw-syntax.md', 'docs/guides/deploy.md'],
  sanitizer: { path: 'docs/style-guide/examples/raw-syntax.md', mustDrop: '<script>' },
  brokenMermaid: 'docs/style-guide/examples/diagrams-and-math.md',
  excludedByConfig: ['docs/_drafts/release-checklist.md'],
  ignoredByGit: ['docs/notes.local.md'],
  links: {
    page: 'docs/style-guide/links.md',
    broken: [
      { href: '../guides/onboarding.md', reason: 'missing page' },
      { href: '../guides/deploy.md#rollback-plan', reason: 'missing heading' },
      { href: '#no-such-heading', reason: 'missing heading on this page' },
      { href: 'writing.assets/logo-2019.png', reason: 'missing image' },
    ],
    caseMismatch: [{ href: '../Glossary.md', target: 'docs/glossary.md' }],
    anchors: [
      { from: 'docs/style-guide/links.md', href: '#broken-links' },
      { from: 'docs/style-guide/links.md', href: '../guides/deploy.md#deploy-steps' },
      { from: 'docs/guides/deploy.md', href: '#roll-back' },
      { from: 'docs/guides/deploy.md', href: '../runbooks/incident-response.md#roll-back-a-deploy' },
      { from: 'docs/glossary.md', href: 'runbooks/incident-response.md#hotfixes' },
    ],
  },
  imageWithoutAlt: 'docs/style-guide/writing.md',
  caseClash: {
    created: false,
    reason:
      'Two paths that differ only in case (glossary.md and Glossary.md) cannot both exist on NTFS or APFS, so none is committed. Tests can create docs/Glossary.md to trigger the clash check.',
    candidate: { existing: 'docs/glossary.md', clashing: 'docs/Glossary.md' },
  },
};
