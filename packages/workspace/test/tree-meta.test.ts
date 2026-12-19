import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeHead, extractPageMeta, findH1, type MetaProfile } from '../src/index';
import { MAX_FULL_PARSED_FRONT_MATTER, MAX_PARSED_HEADINGS, MAX_TITLE_SOURCE } from '../src/tree/meta';

const P: MetaProfile = { titleSource: 'frontmatter-h1-filename', orderKey: 'order' };
const m = (text: string, p: MetaProfile = P) => extractPageMeta(text, p);

describe('page metadata (FR-TREE-03 titles, FR-TREE-04 order, FR-TREE-14 drafts)', () => {
  it('front matter title wins over the H1, then the H1, then nothing (file name)', () => {
    expect(m('---\ntitle: Deploy to production\n---\n\n# Deploy\n')).toMatchObject({ title: 'Deploy to production', titleSource: 'frontmatter' });
    expect(m('# Backend services\n\nText.\n')).toMatchObject({ title: 'Backend services', titleSource: 'h1' });
    expect(m('Just text.\n')).toMatchObject({ title: null, titleSource: null });
    expect(m('---\ntitle: ""\n---\n# From H1\n')).toMatchObject({ title: 'From H1', titleSource: 'h1' });
  });

  it('honours titleSource', () => {
    const text = '---\ntitle: FM\n---\n# H1\n';
    expect(m(text, { ...P, titleSource: 'h1-filename' }).title).toBe('H1');
    expect(m(text, { ...P, titleSource: 'filename' }).title).toBeNull();
  });

  it('reads quoted, commented and numeric front matter values', () => {
    const r = m(`---\ntitle: "Deploy: \\"prod\\""   # shown in tree\ndescription: 'It''s the guide.'\norder: 3\nstatus: draft\nsidebar_position: "7"\n---\n`);
    expect(r).toEqual({ title: 'Deploy: "prod"', titleSource: 'frontmatter', description: "It's the guide.", order: 3, draft: true });
    expect(m('---\nsidebar_position: "7"\n---\n', { ...P, orderKey: 'sidebar_position' }).order).toBe(7);
    expect(m('---\ndraft: true\n---\n').draft).toBe(true);
    expect(m('---\nstatus: published\n---\n').draft).toBe(false);
  });

  it('falls back to a YAML parse for block scalars and nested values of wanted keys only', () => {
    expect(m('---\ntitle: >\n  Folded\n  title\ntags:\n  - a\n---\n').title).toBe('Folded title');
    expect(m('---\ntags:\n  - a\n  - b\ntitle: Flat\n---\n').title).toBe('Flat');
    expect(m('---\ntitle: [broken\n---\n# H\n').title).toBe('H');
  });

  it('hands front matter to the YAML reader up to 8 KB, and reads the first lines of key: value of a longer one (R3-14)', () => {
    // Front matter that needs the YAML reader: the title is a block scalar, and a mapping follows.
    const fm = (padding: number, first = ''): string => `${first}title: >\n  Folded\n  title\nnested:\n  x: ${'y'.repeat(padding)}\n`;
    const page = (yaml: string): string => `---\n${yaml}---\n# Heading\n`;
    // The text between the fences, without the line break before the closing one.
    const padded = (length: number): string => fm(length - (fm(0).length - 1));
    expect(padded(MAX_FULL_PARSED_FRONT_MATTER).length - 1).toBe(MAX_FULL_PARSED_FRONT_MATTER);
    expect(m(page(padded(MAX_FULL_PARSED_FRONT_MATTER)))).toMatchObject({ title: 'Folded title', titleSource: 'frontmatter' });
    // One character more: the YAML reader is not asked, the page is listed by its heading.
    expect(m(page(padded(MAX_FULL_PARSED_FRONT_MATTER + 1)))).toMatchObject({ title: 'Heading', titleSource: 'h1' });
    // The lines of key: value before the first line that is more than that are read at any length; what stands
    // behind it is not.
    expect(m(page(fm(20_000, 'order: 3\nstatus: draft\n')))).toMatchObject({ title: 'Heading', titleSource: 'h1', order: 3, draft: true });
    expect(m(page(`title: Flat title\nnested:\n  x: ${'y'.repeat(20_000)}\norder: 3\n`))).toMatchObject({
      title: 'Flat title',
      titleSource: 'frontmatter',
      order: null,
    });
    expect(m(page(`title: Flat title\nnested:\n  x: y\norder: 3\n`))).toMatchObject({ title: 'Flat title', titleSource: 'frontmatter', order: 3 });
  });

  it('ignores a front matter block that is not closed or not at the start', () => {
    expect(m('---\ntitle: Open\n# Heading\n').title).toBe('Heading');
    expect(m('\n---\ntitle: Late\n---\n# Heading\n').title).toBe('Heading');
  });

  it('finds ATX and setext H1s, skipping code fences, comments and other levels', () => {
    expect(findH1('## Two\n# One #\n')).toBe('One');
    expect(findH1('#NoSpace\n# Real\n')).toBe('Real');
    expect(findH1('```md\n# not a heading\n```\n# After fence\n')).toBe('After fence');
    expect(findH1('~~~~\n# x\n~~~\n# still code\n~~~~\n# Out\n')).toBe('Out');
    expect(findH1('<!--\n# hidden\n-->\n# Shown\n')).toBe('Shown');
    expect(findH1('Setext title\nover two lines\n===\n')).toBe('Setext title over two lines');
    expect(findH1('- item\n===\n# Atx\n')).toBe('Atx');
    expect(findH1('    # indented code\n# Real\n')).toBe('Real');
    expect(findH1('#\n# Second\n')).toBe('Second');
    expect(findH1('Para\n\n---\n')).toBeNull();
  });

  it('strips inline markup from headings', () => {
    expect(findH1('# **Deploy** to _production_ with `make` [docs](x.md)\n')).toBe('Deploy to production with make docs');
    expect(findH1('# Logo ![alt](l.png) here\n')).toMatch(/^Logo (alt )?here$/); // image alt text: @gitedit/markdown decides
    expect(findH1('# Caf&eacute; &amp; Bar \\*not em\\*\n')).toBe('Café & Bar *not em*');
    expect(findH1('# A <span>b</span> c\n')).toBe('A b c');
  });

  it('shows the first 256 characters of a longer heading and … (R3-14)', () => {
    expect(MAX_TITLE_SOURCE).toBe(256);
    const a = (n: number) => 'a'.repeat(n);
    // 256 characters are not cut, with and without markup.
    expect(findH1(`# ${a(256)}\n`)).toBe(a(256));
    expect(findH1(`# **${a(252)}**\n`)).toBe(a(252));
    expect(findH1(`# ${a(257)}\n`)).toBe(`${a(256)}…`);
    expect(m(`# ${a(64_000)}\n`)).toMatchObject({ title: `${a(256)}…`, titleSource: 'h1' });
    // A cut inside markup leaves the markup as written.
    expect(findH1(`# **${a(253)}**\n`)).toBe(`*${a(253)}…`);
    expect(findH1(`# [${a(256)}](target.md)\n`)).toBe(`[${a(255)}…`);
    // A surrogate pair is not cut in two: 😀 at 255 and 256 goes whole, at 254 and 255 it stays whole.
    expect(findH1(`# ${a(255)}😀b\n`)).toBe(`${a(255)}…`);
    expect(findH1(`# ${a(254)}😀b\n`)).toBe(`${a(254)}😀…`);
    expect(findH1(`# ${a(254)}😀\n`)).toBe(`${a(254)}😀`);
    // White space at the cut goes; the closing # of the heading are not part of its text.
    expect(findH1(`# ${a(255)} b\n`)).toBe(`${a(255)}…`);
    expect(findH1(`# ${a(256)} ##\n`)).toBe(a(256));
    // A setext heading: its lines joined by a space, then cut.
    expect(findH1(`${'abcdefghi\n'.repeat(40)}===\n`)).toBe(`${'abcdefghi '.repeat(25)}abcdef…`);
    // A long heading without any text is no title: the next heading is.
    expect(findH1(`# ${'<br>'.repeat(100)}\n\n# Next\n`)).toBe('Next');
    expect(findH1(`# ${'![](logo.png)'.repeat(60)}\n\n# Next\n`)).toBe('Next');
    // The front matter title is not cut.
    expect(m(`---\ntitle: ${a(300)}\n---\n`).title).toBe(a(300));
  });

  it('does not count what a title never shows: a long heading with badges, a logo or a long link keeps its title (R3-14)', () => {
    // The first headings of ordinary READMEs (review of pull request 160): what makes them long are addresses. Each
    // was shown as Markdown source cut at 256 characters.
    const badges =
      'MyProject [![Build Status](https://github.com/org/repo/actions/workflows/ci.yml/badge.svg)](https://github.com/org/repo/actions/workflows/ci.yml) ' +
      '[![npm version](https://img.shields.io/npm/v/my-project.svg?style=flat-square)](https://www.npmjs.com/package/my-project) ' +
      '[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)';
    const logo =
      '<img src="https://raw.githubusercontent.com/some-organisation/some-repository/refs/heads/main/docs/assets/images/logo-horizontal-dark-background-transparent.svg?sanitize=true&cache=20260101" ' +
      'alt="MyProject logo" width="320" height="80" align="left"> MyProject handbook';
    const linkedLogo =
      '[![MyProject](https://raw.githubusercontent.com/some-organisation/some-repository/refs/heads/main/docs/assets/images/logo-horizontal-dark-background-transparent.svg?sanitize=true)]' +
      '(https://www.example.org/products/my-project/documentation/getting-started/index.html?utm_source=github) handbook';
    const longLink = `Release notes for [version 2.0](https://example.org/${'releases/'.repeat(30)}v2) of the product`;
    for (const heading of [badges, logo, linkedLogo, longLink]) expect(heading.length).toBeGreaterThan(MAX_TITLE_SOURCE);
    expect(findH1(`# ${badges}\n`)).toBe('MyProject');
    expect(findH1(`# ${logo}\n`)).toBe('MyProject handbook');
    expect(findH1(`# ${linkedLogo}\n`)).toBe('handbook');
    expect(findH1(`# ${longLink}\n`)).toBe('Release notes for version 2.0 of the product');
    expect(m(`${longLink}\n===\n`)).toMatchObject({ title: 'Release notes for version 2.0 of the product', titleSource: 'h1' });
    expect(findH1(`# ${'<a>'.repeat(100)}Text\n`)).toBe('Text');
    // The same title as for the heading with short addresses, which goes to the parser whole.
    const short = (heading: string) => heading.replace(/\]\([^)]*\)/g, '](#)');
    for (const heading of [badges, linkedLogo, longLink])
      expect([short(heading).length < MAX_TITLE_SOURCE, findH1(`# ${heading}\n`)]).toEqual([true, findH1(`# ${short(heading)}\n`)]);

    const a = (n: number) => 'a'.repeat(n);
    const address = `https://example.org/${'x'.repeat(300)}`;
    // An address with ( ) inside, with a title, and one in < >.
    expect(findH1(`# [Wiki](${address}_(disambiguation) "A (long) title") ${a(10)}\n`)).toBe(`Wiki ${a(10)}`);
    expect(findH1(`# [Docs](<${address} with spaces>) ${a(10)}\n`)).toBe(`Docs ${a(10)}`);
    expect(findH1(`# [Wiki](${address} (a (title)) ${a(10)}\n`)).toBe(`Wiki ${a(10)}`);
    // What is shown as it is written is kept: a code span, an address in < >, a character after a backslash.
    expect(findH1(`# Use \`<b>\` and \`\`[a](b)\`\` ${a(260)}\n`)).toBe(`Use <b> and [a](b) ${a(231)}…`);
    expect(findH1(`# Use \`[a](${address})\` ${a(10)}\n`)).toBe(`${`Use \`[a](${address}`.slice(0, 256)}…`);
    expect(findH1(`# See <https://example.org/docs> \\<b> \\[a](x) ${a(260)}\n`)).toBe(`See https://example.org/docs <b> [a](x) ${a(212)}…`);
    expect(findH1(`# Mail <docs@example.org> ${'<br>'.repeat(80)}\n`)).toBe('Mail docs@example.org');
    // One $ opens no math: the badges behind a price are left out as before (third review of pull request 160).
    expect(findH1(`# Price $5 [![Build](${address})](${address}) [![npm](${address})](${address}) ${a(10)}\n`)).toBe(`Price $5 ${a(10)}`);
    expect(findH1(`# [Docs](${address}) for $HOME <img src="${address}"> ${a(10)}\n`)).toBe(`Docs for $HOME ${a(10)}`);
    // A comment, and a tag with > inside a quoted value.
    expect(findH1(`# A <!-- ${a(300)} > --> B <img alt="1 > 0" src="${address}"> C\n`)).toBe('A B C');
    // The cut and … come after 256 characters that are kept, however long the addresses and tags between them are:
    // a link counts as its text and `[](#)`, a tag as `<b>`, so 24 of these 80 links are shown.
    const words = Array.from({ length: 80 }, (_, i) => `[w${i % 10}](${address})<br class="${a(40)}">`).join(' ');
    expect(findH1(`# ${words}\n`)).toBe(`${Array.from({ length: 24 }, (_, i) => `w${i % 10}`).join(' ')}…`);
    // Tags without anything between them count as one.
    expect(findH1(`# ${'<a><!-- b --></a>'.repeat(100)}Text\n`)).toBe('Text');
    // The end of a link at the cut is added: no bracket is left open for it.
    expect(findH1(`# [${a(255)}](${address})\n`)).toBe(a(255));
    expect(findH1(`# ${a(248)} [![${a(4)}](${address})](${address})\n`)).toBe(a(248));
    expect(findH1(`# [${a(255)}](${address}) and more\n`)).toBe(`${a(255)}…`);
    // What has no end is text: an address without its ), a tag without its >, backticks without their pair.
    expect(findH1(`# ${a(250)} [b](c <d \`e\n`)).toBe(`${a(250)} [b](c…`);
    expect(findH1(`# ${a(100)} [b](c <d \`e ${a(160)}\n`)).toBe(`${a(100)} [b](c <d \`e ${a(143)}…`);
  });

  it('reads the start of a long heading as the parser reads the same start of a short one (R3-14)', () => {
    // Second review of pull request 160: what only looks like a link, a tag or a code span was taken for one in a
    // heading of more than 256 characters. Each start here is read by the parser itself in the short heading.
    const tail = 'a'.repeat(300);
    for (const [start, title] of [
      // An address has no blank: these are text. A title stands behind the address, in quotes or in ( ).
      ['[1](see below) and', '[1](see below) and'],
      ['[a](b c) and', '[a](b c) and'],
      ['[a](b\\ c) and', '[a](b\\ c) and'],
      ['[a](b "x)y") and', 'a and'],
      ["[a](b 'x)y' ) and", 'a and'],
      ['[a](b (x y)) and', 'a and'],
      ['[a](b (x (y)) and', 'a and'],
      ['[a]( b ) and', 'a and'],
      ['[a](b "x) and', '[a](b "x) and'],
      // In < > an address may have blanks and a ).
      ['[a](<b)c d>) and', 'a and'],
      ['[docs](<a)b>) and ![logo](u "a) b") and', 'docs and and'],
      ['[a](<b) and', '[a](<b) and'],
      // No link inside a link, but an image; an image shows nothing.
      ['[a [b](c) d](e) and', '[a b d](e) and'],
      ['[a ![b](c) d](e) and', 'a d and'],
      ['![a [b](c) d](e) and', 'and'],
      ['\\![a](b) and !\\[a](b) and', '!a and ![a](b) and'],
      // A tag has a name and attributes behind it; a mail address and a web address in < > are shown.
      ['Map<String, List<Integer>> for', 'Map<String, List> for'],
      ['a <b, c> d', 'a <b, c> d'],
      ['a <b> c </b> d <br/> e', 'a c d e'],
      ['if a <b and c> d', 'if a d'],
      ['if a <5 and b> c', 'if a <5 and b> c'],
      ['a <b [<br/>] c', 'a <b [] c'],
      ['a <b c=d/e> <b c=/e> f', 'a <b c=d/e> f'],
      ['a <!--> b --> <!x> c <!5> d <?e?> f', 'a b --> c <!5> d f'],
      ['<me@example.org> and <https://example.org/a>', 'me@example.org and https://example.org/a'],
      ['<me@example.org-> and <h:> and <ab:> and <me@@example.org>', '<me@example.org-> and <h:> and ab: and <me@@example.org>'],
      // A tag keeps apart what stands around it, as it does for the parser.
      ['snake<br>_case_ and', 'snakecase and'],
      ['www.example.org/><i>a</i> and', 'www.example.org/>a and'],
      // Backticks without a run of the same length behind them are text, all of the run.
      ['``` a `` b', '``` a `` b'],
      ['```` a `b` ``', '```` a b ``'],
      // What the parser tried and gave up stays that: a link or a tag behind it is kept as written where a short one
      // in its place would turn what was given up into an address in < >, a tag or a link.
      ['[<a:b](x "t")> and', '<a:b> and'],
      ["<a b='x <i c=\"'\"> y'> and", "<a b='x y'> and"],
      ['[a](</b><br/>) and', '[a]() and'],
      ["[a](<a b='>'>) and", '[a]() and'],
      ['[a](x<i a=">">y) and', '[a](xy) and'],
      ['a <!-- b [c](d) e', 'a <!-- b c e'],
      ['a [b](c "d [e](f) g', 'a [b](c "d e g'],
      // A web address that is written out takes a [ and a backslash with it, unless a [ waits for its ] before it.
      ['https://e.x?[a](b) and', 'https://e.x?[a](b) and'],
      ['https://e.x/\\<?a?> and', 'https://e.x/\\ and'],
      ['[x https://e.x/[a](b) c](d) and', '[x https://e.x/a c](d) and'],
      ['\\https://e.x/[a](b) and', '\\https://e.x/[a](b) and'],
      // Third review of pull request 160: in math, a tag and an address are part of the formula. From a $ on that
      // may open math (one with another $ behind it), the heading is kept as written; a $ in a code span, an address
      // or a tag opens none.
      ['Solving $x<y>z$ fast', 'Solving x<y>z fast'],
      ['The map $f[i](x)$ and', 'The map f[i](x) and'],
      ['Types $`Map<K, V>`$ in', 'Types Map<K, V> in'],
      ['a $$[x](y)$$ <i>c</i> and', 'a [x](y) c and'],
      ['Price $5 for [docs](u) and $6 for <i>more</i> and', 'Price $5 for docs and $6 for more and'],
      ['Price $5 for [docs](u) and <i>more</i> and', 'Price $5 for docs and more and'],
      ['`$` and $x [a](b$c) <i>d</i> and', '$ and $x a d and'],
      ['\\$[x](y)$ <i>c</i> and', '$x$ c and'],
      ['`$` [x](y) $ <i>c</i> and', '$ x $ c and'],
      ['[a](b$c) <i>d</i> $e<i>$ and', 'a d e<i> and'],
      ['<a t="$">x</a> [l](m) $<i>$ and', 'x l <i> and'],
    ] as const) {
      expect([start, findH1(`# ${start} z\n`)]).toEqual([start, `${title} z`]);
      const long = findH1(`# ${start} ${tail}\n`);
      expect([start, long?.startsWith(`${title} aaaaaaaa`), long?.endsWith('a…')]).toEqual([start, true, true]);
    }
  });

  it('reads the start of any long heading as the parser reads it in a short one (R3-14)', { timeout: 60_000 }, () => {
    // Pieces that open, close and break links, images, tags, comments, addresses in < >, code spans and math, and
    // whole ones.
    const pieces = [
      '[a]',
      '[',
      ']',
      '(',
      ')',
      '<',
      '>',
      '"',
      "'",
      ' ',
      ' ',
      'b',
      'c d',
      '`',
      '``',
      '!',
      '\\',
      '<b',
      '</b>',
      '<br/>',
      'x@y.z',
      'https://e.x',
    ].concat(
      [
        '&lt;',
        '*',
        '_',
        '](',
        '](<',
        '<!--',
        '-->',
        '=',
        '/',
        '^',
        'a=',
        '="',
        "='",
        '<a ',
        '<a b',
        '--',
        '?',
        ' x',
        '\t',
        '.',
        ':',
        '@',
        '-',
        'http:',
        '<!',
        '<?',
      ],
      ['<![CDATA[', ']]>', '?>', '#', '~~', '**', '&amp;', 'www.e.x', 'https://e.x/', 'WWW.', 'x.y', '\\h', 'ttp://', '~'],
      ['[a](b)', '[a](b "t")', '<i x="y">', "<i x='>'>", '`c`', '![a](b)', '<a:b>', '[a](<b c>)', '<!-- c -->', '</i>', '](b)', '(<i>)', '<?a?>', '<i x='],
      ['"t")', ' "', '](b ('],
      // Math: all of it is the formula, whatever stands in it.
      ['$', '$', '$$', '$x$', '$`', '`$', '\\$', '$ ', ' $', '$$$', '$a', 'b$'],
    );
    const tail = 'a'.repeat(300);
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...pieces), { minLength: 1, maxLength: 12 }), (parts) => {
        const start = `${parts.join('')} q`;
        const title = findH1(`# ${start} z\n`) ?? '';
        const long = findH1(`# ${start} ${tail}\n`) ?? '';
        expect([start, long.slice(0, title.length + 7)]).toEqual([start, `${title.slice(0, -1)}aaaaaaaa`]);
      }),
      { numRuns: 6000 },
    );
  });

  it('asks the Markdown parser about the first 32 headings of markup alone, then strips markup itself (R3-14)', () => {
    expect(MAX_PARSED_HEADINGS).toBe(32);
    const empty = (n: number) => '# <a>\n'.repeat(n);
    // The parser knows a comment in a heading; the tree's own expressions leave it as written.
    expect(findH1(`${empty(31)}# <!-- c --> **Title** \\*\n`)).toBe('Title *');
    expect(findH1(`${empty(32)}# <!-- c --> **Title** \\*\n`)).toBe('<!-- c --> Title *');
    expect(findH1(`${'<a>\n===\n\n'.repeat(32)}Setext **title**\n===\n`)).toBe('Setext title');
    // Headings without markup never go to the parser and do not count.
    expect(findH1(`${'#\n'.repeat(100)}${empty(31)}# <!-- c --> Title\n`)).toBe('Title');
    // Every page has its own count.
    expect(m(`${empty(40)}# After\n`).title).toBe('After');
    expect(findH1('# <!-- c --> Title\n')).toBe('Title');
  });

  it('decodes heads: BOM, CRLF, truncation at a line break, binary', () => {
    const enc = new TextEncoder();
    expect(decodeHead(new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('# Title\r\nText\r\n')]))).toBe('# Title\nText\n');
    const long = enc.encode(`# Café\n${'é'.repeat(100)}\n`);
    expect(decodeHead(long, 12)).toBe('# Café\n');
    expect(decodeHead(new Uint8Array([0, 1, 2, 3]))).toBeNull();
    expect(m(decodeHead(enc.encode('---\r\ntitle: CRLF page\r\n---\r\n'))!).title).toBe('CRLF page');
  });
});
