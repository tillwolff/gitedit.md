import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { createMockServices, type MockAppServices } from '../services/mock';
import { buildContextBundle, bundleScope, formatContextBundle } from './contextBundle';

/** "Copy pages as Markdown" (FR-AI-04, F14): the context bundle of a page or folder for AI tools outside the app. */
let services: MockAppServices | null = null;
afterEach(() => {
  services?.dispose();
  services = null;
});

describe('context bundle (FR-AI-04)', () => {
  it('puts each page in a tag with its path and title, text unchanged, after one line about the pages', () => {
    const text = formatContextBundle({
      repository: 'acme/platform',
      request: { title: 'Guides', kind: 'page' },
      pages: [
        { path: 'docs/guides/README.md', title: 'Guides', text: '# Guides\n\nAll guides.\n' },
        { path: 'docs/guides/a&b.md', title: 'Say "hi" <now>', text: 'No newline at the end' },
        { path: 'docs/guides/empty.md', title: 'Empty', text: '' },
      ],
    });
    expect(text).toBe(
      'Markdown pages from the repository acme/platform: “Guides” and the 2 pages below it. Each <page> tag holds one file as it is, with its path in the repository; links between the pages are relative to those paths.\n' +
        '\n' +
        '<page path="docs/guides/README.md" title="Guides">\n# Guides\n\nAll guides.\n</page>\n' +
        '\n' +
        '<page path="docs/guides/a&amp;b.md" title="Say &quot;hi&quot; &lt;now>">\nNo newline at the end\n</page>\n' +
        '\n' +
        '<page path="docs/guides/empty.md" title="Empty">\n</page>\n',
    );
  });

  it('says what it holds: a page alone, a page with pages below, the pages of a folder', () => {
    expect(bundleScope({ title: 'Deploy', kind: 'page' }, 1)).toBe('“Deploy”');
    expect(bundleScope({ title: 'Architecture', kind: 'page' }, 2)).toBe('“Architecture” and the page below it');
    expect(bundleScope({ title: 'guides', kind: 'folder' }, 1)).toBe('the page in “guides”');
    expect(bundleScope({ title: 'guides', kind: 'folder' }, 3)).toBe('the 3 pages in “guides”');
  });

  it('leaves out a page it cannot read and names it; fails when none can be read', async () => {
    services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const s = services;
    const real = s.pages.markdown.bind(s.pages);
    vi.spyOn(s.pages, 'markdown').mockImplementation((p) => (p.endsWith('testing.md') ? Promise.reject(new GitEditError('NOT_FOUND', 'gone')) : real(p)));
    const pages = [
      { path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 0 },
      { path: 'docs/guides/testing.md', title: 'Testing', depth: 0 },
    ];
    const bundle = await buildContextBundle(s, { title: 'guides', kind: 'folder', pages });
    expect(bundle.pages).toBe(1);
    expect(bundle.skipped.map((p) => p.title)).toEqual(['Testing']);
    expect(bundle.words).toBeGreaterThan(50);
    expect(bundle.text).toContain('<page path="docs/guides/deploy.md"');
    expect(bundle.text).not.toContain('testing.md');
    await expect(buildContextBundle(s, { title: 'Testing', kind: 'page', pages: [pages[1]!] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(buildContextBundle(s, { title: 'none', kind: 'folder', pages: [] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const stop = new AbortController();
    stop.abort();
    await expect(buildContextBundle(s, { title: 'guides', kind: 'folder', pages }, stop.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
