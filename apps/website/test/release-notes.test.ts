import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compareVersions, formatReleaseDate, parseReleaseNotes, renderInline, renderReleaseNotesHtml } from '../src/release-notes';
import { DEFAULT_SITE_CONFIG, RELEASE_NOTES_PATH, renderReleaseNotesPage } from '../vite.config';

const releaseNotes = readFileSync(RELEASE_NOTES_PATH, 'utf8');
const releaseNotesHtml = readFileSync(new URL('../release-notes.html', import.meta.url), 'utf8');
const desktop = JSON.parse(readFileSync(new URL('../../desktop/package.json', import.meta.url), 'utf8')) as { version: string };

const SAMPLE = `# Release notes

Maintainer notes are not part of the page.

- Not an item either.

## Next

### Fixed

- Something unreleased.

## 0.2.0 (2026-10-07)

A summary
on two lines.

### New

- First item with \`code\`,
  continued here.
- **Bold** and [a link](https://example.org/?a=1&b=2).

### Fixed

- A fix.

## 0.1.0 (2026-10-05)

### New

- The first version.
`;

describe('parseReleaseNotes (D-29)', () => {
  it('reads Next and the versions, joining summary and continuation lines', () => {
    expect(parseReleaseNotes(SAMPLE)).toEqual([
      { version: null, date: null, summary: '', groups: [{ title: 'Fixed', items: ['Something unreleased.'] }] },
      {
        version: '0.2.0',
        date: '2026-10-07',
        summary: 'A summary on two lines.',
        groups: [
          { title: 'New', items: ['First item with `code`, continued here.', '**Bold** and [a link](https://example.org/?a=1&b=2).'] },
          { title: 'Fixed', items: ['A fix.'] },
        ],
      },
      { version: '0.1.0', date: '2026-10-05', summary: '', groups: [{ title: 'New', items: ['The first version.'] }] },
    ]);
  });

  it('accepts an empty Next, CRLF line endings and HTML comments', () => {
    const releases = parseReleaseNotes('## Next\r\n\r\n<!-- nothing yet -->\r\n\r\n## 1.0.0 (2026-01-01)\r\n\r\n### New\r\n\r\n- One.\r\n');
    expect(releases.map((r) => [r.version, r.groups.length])).toEqual([
      [null, 0],
      ['1.0.0', 1],
    ]);
  });

  it('ignores whole multiline comments and refuses to hide later sections behind a broken comment (#187)', () => {
    const markdown = '## Next\n<!-- draft\n## 2.0.0 (2026-03-01)\n-->\n## 1.0.0 (2026-01-01)\n';
    expect(parseReleaseNotes(markdown).map((release) => release.version)).toEqual([null, '1.0.0']);
    expect(() => parseReleaseNotes(markdown.replace('-->', ''))).toThrow(/line 2: unclosed comment/);
    expect(() => parseReleaseNotes(markdown.replace('-->', '--> hidden'))).toThrow(/line 4: a comment/);
  });

  it('rejects anything outside the format', () => {
    const parse = (body: string) => () => parseReleaseNotes(`## 1.0.0 (2026-01-01)\n\n${body}\n`);
    expect(() => parseReleaseNotes('## 1.0\n')).toThrow(/line 1: expected "## Next" or "## x.y.z \(YYYY-MM-DD\)"/);
    expect(() => parseReleaseNotes('## 1.0.0 (2026-02-30)\n')).toThrow(/not a date/);
    expect(parse('### Changed\n\n- x')).toThrow(/groups are New, Improved, Fixed, Security/);
    expect(parse('- x')).toThrow(/needs a "### " group/);
    expect(parse('### New\n\n- x\n\n### New\n\n- y')).toThrow(/appears twice/);
    expect(parse('### New')).toThrow(/empty group/);
    expect(parse('### New\n\n1. x')).toThrow(/only/);
    expect(parse('### New\n\n- x\n\n> quote')).toThrow(/only/);
    expect(parse('### New\n\n- x\n\nloose text')).toThrow(/summary paragraph/);
    expect(parse('One paragraph.\n\nAnother one.')).toThrow(/summary paragraph/);
    expect(parse('#### Deeper')).toThrow(/only/);
  });

  it('wants Next first and the versions newest first', () => {
    expect(() => parseReleaseNotes('## 1.0.0 (2026-01-01)\n\n## Next\n')).toThrow(/must be the first section/);
    expect(() => parseReleaseNotes('## 1.0.0 (2026-01-01)\n\n## 1.1.0 (2026-01-02)\n')).toThrow(/must be older than 1.0.0/);
    expect(() => parseReleaseNotes('## 1.0.0 (2026-01-01)\n\n## 1.0.0 (2026-01-01)\n')).toThrow(/must be older/);
    expect(() => parseReleaseNotes('## 1.0.0 (2026-01-01)\n\n## 0.9.0 (2026-02-01)\n')).toThrow(/dated after 1.0.0/);
  });
});

describe('renderInline', () => {
  it('renders code, bold and http(s) links and escapes everything else', () => {
    expect(renderInline('Use `<b>` & **New `page`** [here](https://x.example/?a=1&b="2")')).toBe(
      'Use <code>&lt;b&gt;</code> &amp; <strong>New <code>page</code></strong> <a href="https://x.example/?a=1&amp;b=&quot;2&quot;">here</a>',
    );
    expect(renderInline('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('treats long runs of incomplete links as text and resumes at the next valid link (#183, #187)', () => {
    const broken = '['.repeat(50_000) + '] ' + '[x](url'.repeat(50_000);
    expect(renderInline(broken + ' [**open**](https://[::1]/) and [two](https://example.org)')).toBe(
      broken + ' <a href="https://[::1]/"><strong>open</strong></a> and <a href="https://example.org">two</a>',
    );
    expect(renderInline('[x](unfinished **bold** and `code`')).toBe('[x](unfinished <strong>bold</strong> and <code>code</code>');
  });

  it('rejects links that are not absolute http(s) URLs', () => {
    expect(() => renderInline('[x](javascript:alert(1))')).toThrow(/http\(s\)/);
    expect(() => renderInline('[x](../README.md)')).toThrow(/http\(s\)/);
  });
});

describe('renderReleaseNotesHtml', () => {
  it('renders the released versions newest first, the first marked Latest, without Next', () => {
    const html = renderReleaseNotesHtml(parseReleaseNotes(SAMPLE), '');
    expect(html).not.toContain('Something unreleased');
    expect([...html.matchAll(/<article class="release" id="([^"]+)"/g)].map(([, id]) => id)).toEqual(['v0.2.0', 'v0.1.0']);
    expect(html).toContain('<h2 id="v0.2.0-title"><a class="release__anchor" href="#v0.2.0">Version 0.2.0</a></h2>');
    expect(html).toContain('<time datetime="2026-10-07">7 October 2026</time> <span class="badge">Latest</span>');
    expect(html.match(/Latest/g)).toHaveLength(1);
    expect(html).toContain('<p class="release__summary">A summary on two lines.</p>');
    expect(html).toContain('<li>First item with <code>code</code>, continued here.</li>');
  });

  it('ends each version with the links to its downloads, if it has any', () => {
    const html = renderReleaseNotesHtml(parseReleaseNotes(SAMPLE), '', (version) =>
      version === '0.1.0' ? [{ platform: 'Windows & co', href: '/download/windows/0.1.0', size: '116 MB' }] : [],
    );
    const [newest = '', oldest = ''] = html.split('</article>');
    expect(newest).not.toContain('Download');
    expect(oldest).toContain('<h3 class="release__group">Download</h3>');
    expect(oldest).toContain(
      '<li><a href="/download/windows/0.1.0">Windows &amp; co<span class="visually-hidden">, version 0.1.0</span></a> <span class="release__size">116 MB</span></li>',
    );
  });

  it('needs at least one released version', () => {
    expect(() => renderReleaseNotesHtml(parseReleaseNotes('## Next\n'))).toThrow(/no released version/);
  });

  it('formats dates in English whatever the locale', () => {
    expect(formatReleaseDate('2026-01-05')).toBe('5 January 2026');
    expect(formatReleaseDate('2026-12-31')).toBe('31 December 2026');
  });
});

describe('compareVersions', () => {
  it('orders releases by number and betas by their number, each before its release (D-41)', () => {
    const sorted = ['0.10.0', '0.9.1', '0.11.0-beta.10', '0.11.0', '0.11.0-beta.2', '0.2.0', '1.0.0-beta.1', '0.11.0-beta.9'].sort(compareVersions);
    expect(sorted).toEqual(['0.2.0', '0.9.1', '0.10.0', '0.11.0-beta.2', '0.11.0-beta.9', '0.11.0-beta.10', '0.11.0', '1.0.0-beta.1']);
    expect(compareVersions('0.11.0-beta.3', '0.11.0-beta.3')).toBe(0);
    expect(compareVersions('0.11.0', '0.11.0')).toBe(0);
  });
});

describe('docs/RELEASE_NOTES.md', () => {
  const releases = parseReleaseNotes(releaseNotes);

  it('keeps Next empty for the fragment workflow (#187) and lists every version back to 0.1.0', () => {
    expect(releases[0]).toEqual({ version: null, date: null, summary: '', groups: [] });
    expect(releases.at(-1)?.version).toBe('0.1.0');
  });

  it("has a section for the desktop app's version (bump both in the release commit)", () => {
    expect(releases[1]?.version).toBe(desktop.version);
  });

  it('fills the release notes page', () => {
    const html = renderReleaseNotesPage(releaseNotesHtml, releaseNotes);
    expect(html).not.toContain('<!-- release-notes -->');
    expect(html).toContain(`id="v${desktop.version}"`);
    expect(html).toContain('id="v0.1.0"');
    expect(html).not.toContain('/download/');
  });

  it('links the downloads of every version in the bucket manifest', () => {
    const build = (version: string) => ({ windows: { version, size: 275_000_000 } });
    const config = { ...DEFAULT_SITE_CONFIG, releases: { '0.1.0': build('0.1.0'), [desktop.version]: build(desktop.version) } };
    const html = renderReleaseNotesPage(releaseNotesHtml, releaseNotes, config);
    expect(html).toContain(
      `<a href="/download/windows/0.1.0">Windows<span class="visually-hidden">, version 0.1.0</span></a> <span class="release__size">275 MB</span>`,
    );
    expect(html).toContain(`href="/download/windows/${desktop.version}"`);
    expect(html.match(/href="\/download\//g)).toHaveLength(2);
  });
});
