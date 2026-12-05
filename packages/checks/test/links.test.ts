import { describe, expect, it } from 'vitest';
import { planFix, type ExternalLinkResult } from '../src/index';
import { applyFix, check, covered } from './helpers';

/** Link rules (FR-CHECK-10, FR-CHECK-11, FR-LINK-03, FR-LINK-04). */

const PAGE = 'docs/guides/deploy.md';
const FILES = [
  'docs/guides/deploy.md',
  'docs/guides/hotfix-process.md',
  'docs/guides/rollback.md',
  'docs/glossary.md',
  'docs/reference/cli.md',
  'docs/reference/api keys.md',
  'docs/images/logo.png',
  'docs/architecture/README.md',
  'Users/readme.md',
];
const at = (text: string, needle: string) => ({ from: text.indexOf(needle), to: text.indexOf(needle) + needle.length });

describe('link/broken-internal', () => {
  it('reports a missing page on the whole link, with a near-match fix and "Remove link"', () => {
    const text = 'Use the [hotfix process](hotfix.md) instead.\n';
    const [p, ...rest] = check(text, 'link/broken-internal', { page: PAGE, files: FILES });
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ ...at(text, '[hotfix process](hotfix.md)'), severity: 'error', line: 1, column: 9 });
    expect(p!.message).toBe('This link points to docs/guides/hotfix.md, which doesn’t exist.');
    expect(p!.data).toEqual({ href: 'hotfix.md', target: 'docs/guides/hotfix.md' });
    expect(p!.fixes.map((f) => [f.label, f.autofix])).toEqual([
      ['Change to docs/guides/hotfix-process.md', false],
      ['Remove link', false],
    ]);
    expect(applyFix(text, p!, 0)).toBe('Use the [hotfix process](hotfix-process.md) instead.\n');
    expect(applyFix(text, p!, 1)).toBe('Use the hotfix process instead.\n');
    expect(p!.actions).toEqual(['ignore-once', 'ignore-rule-page', 'disable-rule']);
  });

  it('offers the only file with the same name elsewhere, keeping the anchor and the ./ style', () => {
    const text = '[CLI](./cli.md#install)\n';
    const [p] = check(text, 'link/broken-internal', { page: PAGE, files: FILES });
    expect(p!.fixes[0]!.label).toBe('Change to docs/reference/cli.md');
    expect(applyFix(text, p!, 0)).toBe('[CLI](../reference/cli.md#install)\n');
  });

  it('offers a near match within edit distance 2, and nothing when it is ambiguous', () => {
    const text = '[Rollback](rolback.md) and [x](zzz-unknown.md)\n';
    const ps = check(text, 'link/broken-internal', { page: PAGE, files: FILES });
    expect(ps.map((p) => p.fixes.map((f) => f.label))).toEqual([['Change to docs/guides/rollback.md', 'Remove link'], ['Remove link']]);
  });

  it('keeps the author’s destination style in the "Change to" fix (angle brackets, %20, title)', () => {
    const text = '[a](<../reference/api key.md> "T") [b](../reference/api%20key.md)\n';
    const ps = check(text, 'link/broken-internal', { page: PAGE, files: FILES });
    expect(ps.map((p) => applyFix(text, p, 0))).toEqual([
      '[a](<../reference/api keys.md> "T") [b](../reference/api%20key.md)\n',
      '[a](<../reference/api key.md> "T") [b](../reference/api%20keys.md)\n',
    ]);
  });

  it('reports a missing folder and extension-less routes (fix to the page)', () => {
    const text = '[Old](../old/) and [CLI](/docs/reference/cli)\n';
    const ps = check(text, 'link/broken-internal', { page: PAGE, files: FILES });
    expect(ps.map((p) => p.message)).toEqual([
      'This link points to the folder docs/old/, which doesn’t exist.',
      'This link points to docs/reference/cli, which doesn’t exist.',
    ]);
    expect(applyFix(text, ps[1]!, 0)).toBe('[Old](../old/) and [CLI](/docs/reference/cli.md)\n');
  });

  it('accepts existing pages, folders, encoded and angle-bracket paths, root-relative links and this page', () => {
    const text = [
      '[a](rollback.md) [b](../architecture/) [c](../architecture) [d](../reference/api%20keys.md)',
      '[e](<../reference/api keys.md>) [f](/docs/glossary.md) [g](deploy.md) [h](#) [i](#top) [j]() [k](?x=1)',
      '[l](https://example.com/x.md) [m](mailto:a@b.c) [n]({{< ref "x.md" >}})',
    ].join('\n');
    expect(check(text, 'link/broken-internal', { page: PAGE, files: FILES })).toEqual([]);
  });

  it('checks reference-style links through their definition, reported on the definition', () => {
    const text = 'See [the guide][g].\n\n[g]: missing.md "Title"\n';
    const [p] = check(text, 'link/broken-internal', { page: PAGE, files: FILES });
    expect(covered(text, p!)).toBe('[g]: missing.md "Title"');
    expect(p!.fixes).toEqual([]);
  });
});

describe('link/broken-anchor', () => {
  it('reports a missing heading on this page with a "Change to #slug" fix', () => {
    const text = '# Deploy\n\n## Pipeline\n\nSee [the pipeline](#pipelin).\n';
    const [p] = check(text, 'link/broken-anchor', { page: PAGE, files: FILES });
    expect(p).toMatchObject({ ...at(text, '[the pipeline](#pipelin)'), severity: 'warning', message: 'This page has no heading “pipelin”.' });
    expect(p!.fixes.map((f) => f.label)).toEqual(['Change to #pipeline']);
    expect(applyFix(text, p!)).toBe('# Deploy\n\n## Pipeline\n\nSee [the pipeline](#pipeline).\n');
  });

  it('reports a missing heading on another page only when that page’s headings are known', () => {
    const text = '[Roll back](rollback.md#rollback-plan) [Steps](rollback.md#steps) [CLI](../reference/cli.md#nothing)\n';
    const headings = { 'docs/guides/rollback.md': ['roll-back', 'steps'] };
    const ps = check(text, 'link/broken-anchor', { page: PAGE, files: FILES, headings });
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['[Roll back](rollback.md#rollback-plan)', 'docs/guides/rollback.md has no heading “rollback-plan”.'],
    ]);
    const titled = check(text, 'link/broken-anchor', {
      page: PAGE,
      files: FILES,
      headings,
      pageTitle: (p) => (p === 'docs/guides/rollback.md' ? 'Roll back a release' : undefined),
    });
    expect(titled[0]!.message).toBe('Roll back a release has no heading “rollback-plan”.');
  });

  it('accepts case differences, user-content- prefixes, HTML ids and footnote anchors', () => {
    const text = '## Set Up\n\n<a id="custom-anchor"></a>\n\nText[^1] [a](#Set-Up) [b](#user-content-set-up) [c](#custom-anchor) [d](#fn-1)\n\n[^1]: Note.\n';
    expect(check(text, 'link/broken-anchor', { page: PAGE, files: FILES })).toEqual([]);
  });
});

describe('link/case-mismatch', () => {
  it('reports a link that only works on case-insensitive file systems, with an autofix keeping the style', () => {
    const text = 'See [Glossary](../Glossary.md#terms) and ![Logo](../Images/logo.png).\n';
    const ps = check(text, 'link/case-mismatch', { page: PAGE, files: FILES });
    expect(ps.map((p) => p.message)).toEqual([
      'This link only works on Windows and macOS: the file is glossary.md, not Glossary.md.',
      'This image only works on Windows and macOS: the file is docs/images/logo.png, not docs/Images/logo.png.',
    ]);
    expect(ps[0]!.fixes).toEqual([
      { label: 'Change to ../glossary.md#terms', edits: [{ ...at(text, '../Glossary.md#terms'), insert: '../glossary.md#terms' }], autofix: true },
    ]);
    expect(applyFix(text, ps[1]!)).toBe('See [Glossary](../Glossary.md#terms) and ![Logo](../images/logo.png).\n');
    expect(ps[0]!.data).toEqual({ href: '../Glossary.md#terms', target: 'docs/glossary.md' });
  });

  it('reports a folder link in another letter case as a case mismatch, not as a missing folder', () => {
    // Regression: `Architecture/` for `docs/architecture/` was an error "the folder doesn't exist" whose only fix
    // removed the link (which works on Windows and macOS).
    const text = '[a](../Architecture/) [b](../Architecture) [c](../Architecture/#intro) [d](../Old/)\n';
    expect(check(text, 'link/broken-internal', { page: PAGE, files: FILES }).map((p) => covered(text, p))).toEqual(['[d](../Old/)']);
    const ps = check(text, 'link/case-mismatch', { page: PAGE, files: FILES });
    expect(ps.map((p) => [covered(text, p), p.severity, p.message, p.fixes.map((f) => [f.label, f.autofix])])).toEqual([
      [
        '[a](../Architecture/)',
        'warning',
        'This link only works on Windows and macOS: the folder is architecture/, not Architecture/.',
        [['Change to ../architecture/', true]],
      ],
      [
        '[b](../Architecture)',
        'warning',
        'This link only works on Windows and macOS: the folder is architecture/, not Architecture/.',
        [['Change to ../architecture', true]],
      ],
      [
        '[c](../Architecture/#intro)',
        'warning',
        'This link only works on Windows and macOS: the folder is architecture/, not Architecture/.',
        [['Change to ../architecture/#intro', true]],
      ],
    ]);
    expect(applyFix(text, ps[0]!)).toBe('[a](../architecture/) [b](../Architecture) [c](../Architecture/#intro) [d](../Old/)\n');
    expect(ps[0]!.data).toEqual({ href: '../Architecture/', target: 'docs/architecture' });
  });
});

describe('link/missing-image', () => {
  it('reports missing images (Markdown and HTML) and missing linked files', () => {
    const text = '![Logo](../images/logo-2019.png)\n\n<img src="../images/gone.svg" alt="x">\n\n[Report](files/report.pdf)\n\n![Ok](../images/logo.png)\n';
    const ps = check(text, 'link/missing-image', { page: PAGE, files: FILES });
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['![Logo](../images/logo-2019.png)', 'This image points to docs/images/logo-2019.png, which doesn’t exist.'],
      ['<img src="../images/gone.svg" alt="x">', 'This image points to docs/images/gone.svg, which doesn’t exist.'],
      ['[Report](files/report.pdf)', 'This link points to docs/guides/files/report.pdf, which doesn’t exist.'],
    ]);
    expect(ps[0]!.fixes.map((f) => f.label)).toEqual([]);
    expect(ps[2]!.fixes.map((f) => f.label)).toEqual(['Remove link']);
  });
});

describe('link/undefined-reference and link/unused-definition', () => {
  it('reports [text][label] and [label][] without a definition, not code, escapes or footnotes', () => {
    const text = 'A [full][missing] and [collapsed][] and [ok][d] and `[code][x]` and \\[esc\\][x] and [^1][x].\n\n[d]: x.md\n';
    const ps = check(text, 'link/undefined-reference', { page: PAGE, files: [...FILES, 'docs/guides/x.md'] });
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['[full][missing]', 'The reference “[missing]” has no link definition, so it shows as plain text.'],
      ['[collapsed][]', 'The reference “[collapsed]” has no link definition, so it shows as plain text.'],
    ]);
  });

  it('reports [foo][bar] when bar has no definition even if foo has one (the text then shows as typed)', () => {
    const text = 'See [foo][bar] and [foo].\n\n[foo]: x.md\n';
    const ps = check(text, 'link/undefined-reference', { page: PAGE, files: [...FILES, 'docs/guides/x.md'] });
    expect(ps.map((p) => [covered(text, p), p.from])).toEqual([['[foo][bar]', 4]]);
    expect(ps[0]!.message).toBe('The reference “[bar]” has no link definition, so it shows as plain text.');
  });

  it('never reports code, math, HTML, footnote syntax, links in brackets, task checkboxes or indexing written as text', () => {
    const text = [
      'Code `[a][b]`, math $[a][b]$ and an escape \\[a][b].',
      '',
      '<div>',
      '[a][b] in an HTML block',
      '</div>',
      '',
      'Footnotes [^1][b] and [x][^2], a link in brackets [[text](x.md)][b] and [a [b][c]](x.md).',
      'Indexing matrix[i][j] and arr[0][1].',
      '',
      '- [ ][b] open task',
      '- [x][b] done task',
      '- [X] [ok][d] checked',
      '',
      '```',
      '[a][b]',
      '```',
      '',
      '[d]: x.md',
      '[^1]: Note.',
    ].join('\n');
    const ps = check(text, 'link/undefined-reference', { page: PAGE, files: [...FILES, 'docs/guides/x.md'] });
    expect(ps.map((p) => covered(text, p))).toEqual([]);
  });

  it('still reports the reference after brackets around a link, image links and checkbox-like text outside task lists', () => {
    const text = 'A [[text](x.md)][b][c] and [![logo](x.png)][gone] and [x][y] at the start.\n\n- item [x][z]\n';
    const ps = check(text, 'link/undefined-reference', { page: PAGE, files: [...FILES, 'docs/guides/x.md', 'docs/guides/x.png'] });
    expect(ps.map((p) => covered(text, p))).toEqual(['[b][c]', '[![logo](x.png)][gone]', '[x][y]', '[x][z]']);
  });

  it('names the label as written (code in a collapsed reference) and skips labels that hold code, images or links', () => {
    const text = 'Use [`npm ci`][] here. Not [a][`b`], [a][![i](x.png)] or [a][[l](x.md)].\n';
    const ps = check(text, 'link/undefined-reference', { page: PAGE, files: [...FILES, 'docs/guides/x.md', 'docs/guides/x.png'] });
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['[`npm ci`][]', 'The reference “[`npm ci`]” has no link definition, so it shows as plain text.'],
    ]);
  });

  it('reports unused and repeated definitions with a "Remove definition" fix that removes the line', () => {
    const text = 'Use [a] and ![img][b].\n\n[a]: a.md\n[b]: b.png\n[unused]: c.md\n[a]: again.md\n';
    const ps = check(text, 'link/unused-definition', { page: PAGE, files: FILES });
    expect(ps.map((p) => [covered(text, p), p.severity, p.message])).toEqual([
      ['[unused]: c.md', 'info', 'The link definition “[unused]” is not used on this page.'],
      ['[a]: again.md', 'info', 'The link definition “[a]” repeats an earlier one, so it is never used.'],
    ]);
    expect(applyFix(text, ps[0]!)).toBe('Use [a] and ![img][b].\n\n[a]: a.md\n[b]: b.png\n[a]: again.md\n');
  });

  it('removes a definition inside a block quote or list item without changing what follows it', () => {
    const fixed = (text: string) => {
      const ps = check(text, 'link/unused-definition', { page: PAGE, files: FILES });
      expect(ps).toHaveLength(1);
      expect(planFix(text, ps[0]!, 0)).not.toBeNull();
      return applyFix(text, ps[0]!);
    };
    // The next line of the same quote moves up into its place (no nested quote).
    expect(fixed('Text.\n\n> [unused]: b.md\n> more text\n')).toBe('Text.\n\n> more text\n');
    expect(fixed('> Quote\n>\n> [unused]: b.md\n> more\n')).toBe('> Quote\n>\n> more\n');
    expect(fixed('> > [unused]: b.md\n> > more\n')).toBe('> > more\n');
    // The last line of its quote (or followed by an empty quote line): the whole line goes.
    expect(fixed('Text.\n\n> [unused]: b.md\n>\n> more text\n')).toBe('Text.\n\n>\n> more text\n');
    expect(fixed('Text.\n\n> [unused]: b.md\n')).toBe('Text.\n\n');
    expect(fixed('Text.\n\n> [unused]: b.md\n\nNext.\n')).toBe('Text.\n\n\nNext.\n');
    expect(fixed('Text.\n\n> [unused]: b.md')).toBe('Text.\n\n');
    // List items: the continuation line moves up behind the marker; an item with only the definition goes.
    expect(fixed('- [unused]: b.md\n  more text\n')).toBe('- more text\n');
    expect(fixed('1. [unused]: b.md\n   more text\n')).toBe('1. more text\n');
    expect(fixed('- one\n- [unused]: b.md\n- three\n')).toBe('- one\n- three\n');
    // Indented under a list item: the whole line, indentation included.
    expect(fixed('- item\n\n  [unused]: b.md\n  more\n')).toBe('- item\n\n  more\n');
    // A definition with its title on the next line.
    expect(fixed('> [unused]: b.md\n> "Title"\n> more\n')).toBe('> more\n');
  });
});

describe('link/local-path and link/outside-repo', () => {
  it('reports paths on one computer', () => {
    const text = '[a](C:\\Users\\me\\doc.md) [b](file:///tmp/x.md) [c](/Users/me/x.md) [d](/home/me/x.md) [e](/Users/readme.md)\n';
    const ps = check(text, 'link/local-path', { page: PAGE, files: FILES });
    expect(ps.map((p) => p.data?.href)).toEqual(['C:\\Users\\me\\doc.md', 'file:///tmp/x.md', '/Users/me/x.md', '/home/me/x.md']);
    expect(ps[0]!.message).toBe('This link points to a file on one computer (C:\\Users\\me\\doc.md), which readers can’t open.');
  });

  it('reports relative links that climb out of the repository', () => {
    const text = '[up](../../../../outside.md) and [fine](../../docs/glossary.md)\n';
    const ps = check(text, 'link/outside-repo', { page: PAGE, files: FILES });
    expect(ps.map((p) => [covered(text, p), p.severity])).toEqual([['[up](../../../../outside.md)', 'warning']]);
  });
});

describe('link/external-broken and link/external-redirect (opt-in network)', () => {
  const now = '2026-10-11T10:00:00.000Z';
  const external = new Map<string, ExternalLinkResult>([
    ['https://gone.acme.dev/page', { url: 'https://gone.acme.dev/page', status: 'broken', code: 404, checkedAt: now }],
    ['https://nodns.acme.dev/', { url: 'https://nodns.acme.dev/', status: 'broken', checkedAt: now }],
    ['https://slow.acme.dev/', { url: 'https://slow.acme.dev/', status: 'timeout', checkedAt: now }],
    [
      'https://moved.acme.dev/old',
      { url: 'https://moved.acme.dev/old', status: 'redirect', code: 301, location: 'https://moved.acme.dev/new', checkedAt: now },
    ],
    ['https://temp.acme.dev/', { url: 'https://temp.acme.dev/', status: 'redirect', code: 302, location: 'https://temp.acme.dev/x', checkedAt: now }],
    ['https://ok.acme.dev/', { url: 'https://ok.acme.dev/', status: 'ok', code: 200, checkedAt: now }],
  ]);
  const text = [
    '[a](https://gone.acme.dev/page#frag) [b](https://nodns.acme.dev/) <https://slow.acme.dev/>',
    '[c](https://moved.acme.dev/old "t") https://moved.acme.dev/old [d](https://temp.acme.dev/) [e](https://ok.acme.dev/)',
  ].join('\n');

  it('reports broken links as errors and timeouts as warnings', () => {
    const ps = check(text, 'link/external-broken', { page: PAGE, files: FILES, external });
    expect(ps.map((p) => [covered(text, p), p.severity, p.message])).toEqual([
      ['[a](https://gone.acme.dev/page#frag)', 'error', 'This link to gone.acme.dev is broken: the website answered 404.'],
      ['[b](https://nodns.acme.dev/)', 'error', 'This link to nodns.acme.dev is broken: the website was not found.'],
      ['<https://slow.acme.dev/>', 'warning', 'This link to slow.acme.dev did not answer within 10 seconds.'],
    ]);
  });

  it('reports a link that could not be checked, but not one the host skipped on purpose (private network, ignored domain)', () => {
    const skipped = new Map(external);
    const err = (url: string, notChecked?: 'private-address' | 'ignored-domain'): ExternalLinkResult => ({
      url,
      status: 'error',
      ...(notChecked ? { notChecked } : {}),
      checkedAt: now,
    });
    skipped.set('https://fail.acme.dev/', err('https://fail.acme.dev/'));
    skipped.set('https://wiki.corp.example/', err('https://wiki.corp.example/', 'private-address'));
    skipped.set('https://short.acme.dev/x', err('https://short.acme.dev/x', 'ignored-domain'));
    const t = '[f](https://fail.acme.dev/) [g](https://wiki.corp.example/) <https://short.acme.dev/x>';
    const ps = check(t, 'link/external-broken', { page: PAGE, files: FILES, external: skipped });
    expect(ps.map((p) => [covered(t, p), p.message])).toEqual([['[f](https://fail.acme.dev/)', 'This link to fail.acme.dev could not be checked.']]);
  });

  it('reports permanent redirects with an autofix to the new address (links and literal URLs)', () => {
    const ps = check(text, 'link/external-redirect', { page: PAGE, files: FILES, external });
    expect(ps.map((p) => [covered(text, p), p.severity, p.message])).toEqual([
      ['[c](https://moved.acme.dev/old "t")', 'info', 'This link moved permanently to https://moved.acme.dev/new.'],
      ['https://moved.acme.dev/old', 'info', 'This link moved permanently to https://moved.acme.dev/new.'],
    ]);
    expect(ps.map((p) => p.fixes.map((f) => [f.label, f.autofix]))).toEqual([
      [['Change to https://moved.acme.dev/new', true]],
      [['Change to https://moved.acme.dev/new', true]],
    ]);
    expect(applyFix(text, ps[0]!)).toContain('[c](https://moved.acme.dev/new "t")');
  });

  it('keeps the link’s #fragment in the redirect fix, unless the new address has its own', () => {
    const withAnchor = new Map(external);
    withAnchor.set('https://moved.acme.dev/frag', {
      url: 'https://moved.acme.dev/frag',
      status: 'redirect',
      code: 308,
      location: 'https://moved.acme.dev/new#own',
      checkedAt: now,
    });
    withAnchor.set('https://moved.acme.dev/old?q=1', {
      url: 'https://moved.acme.dev/old?q=1',
      status: 'redirect',
      code: 301,
      location: 'https://moved.acme.dev/new?q=1',
      checkedAt: now,
    });
    const page = [
      '[a](https://moved.acme.dev/old#install "t") <https://moved.acme.dev/old#top> https://moved.acme.dev/old#bare',
      '[b](<https://moved.acme.dev/old#x>) [c](https://moved.acme.dev/old\\#esc) [d](https://moved.acme.dev/frag#mine)',
      '',
      '[e]: https://moved.acme.dev/old?q=1#ref',
      '[e] <a href="https://moved.acme.dev/old#h&amp;i">html</a>',
    ].join('\n');
    const ps = check(page, 'link/external-redirect', { page: PAGE, files: FILES, external: withAnchor });
    expect(ps.map((p) => p.fixes.map((f) => [f.label, f.autofix]))).toEqual([
      [['Change to https://moved.acme.dev/new#install', true]],
      [['Change to https://moved.acme.dev/new#top', true]],
      [['Change to https://moved.acme.dev/new#bare', true]],
      [['Change to https://moved.acme.dev/new#x', true]],
      [['Change to https://moved.acme.dev/new#esc', true]],
      [['Change to https://moved.acme.dev/new#own', true]],
      [['Change to https://moved.acme.dev/new?q=1#ref', true]],
      [['Change to https://moved.acme.dev/new#h&amp;i', true]],
    ]);
    // The message names the address the website answered with.
    expect(ps[0]!.message).toBe('This link moved permanently to https://moved.acme.dev/new.');
    const fixed = ps.reduceRight((acc, p) => applyFix(acc, p), page);
    expect(fixed).toBe(
      [
        '[a](https://moved.acme.dev/new#install "t") <https://moved.acme.dev/new#top> https://moved.acme.dev/new#bare',
        '[b](<https://moved.acme.dev/new#x>) [c](https://moved.acme.dev/new#esc) [d](https://moved.acme.dev/new#own)',
        '',
        '[e]: https://moved.acme.dev/new?q=1#ref',
        '[e] <a href="https://moved.acme.dev/new#h&amp;i">html</a>',
      ].join('\n'),
    );
  });

  it('reports nothing without results or for ignored domains', () => {
    expect(check(text, 'link/external-broken', { page: PAGE, files: FILES })).toEqual([]);
    const config = JSON.stringify({ externalLinks: { ignoreDomains: ['acme.dev'] } });
    expect(check(text, 'link/external-broken', { page: PAGE, files: FILES, external, config })).toEqual([]);
  });
});

describe('link/orphan-page', () => {
  it('reports a page nobody links to, only in all-pages runs, never folder pages or SUMMARY.md', () => {
    const inbound = (p: string) => (p === 'docs/linked.md' ? 2 : 0);
    expect(check('# Lonely\n', 'link/orphan-page', { page: 'docs/lonely.md', inbound })).toMatchObject([
      { from: 0, to: 0, severity: 'info', message: 'No other page links to this page.', quote: { prefix: '', exact: '', suffix: '# Lonely\n' } },
    ]);
    expect(check('# Linked\n', 'link/orphan-page', { page: 'docs/linked.md', inbound })).toEqual([]);
    expect(check('# Docs\n', 'link/orphan-page', { page: 'docs/README.md', inbound })).toEqual([]);
    expect(check('# Docs\n', 'link/orphan-page', { page: 'docs/index.md', inbound })).toEqual([]);
    expect(check('# Summary\n', 'link/orphan-page', { page: 'SUMMARY.md', inbound })).toEqual([]);
    expect(check('# Lonely\n', 'link/orphan-page', { page: 'docs/lonely.md' })).toEqual([]);
  });
});
