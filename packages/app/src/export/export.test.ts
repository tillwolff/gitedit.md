import { describe, expect, it, vi } from 'vitest';
import { createMockServices } from '../services/mock/index';
import { exportFileName } from './actions';
import { buildPagesDocument, pagesOfNode } from './document';

/** Print and export (FR-MD-13): the pages of an export, its file name and its document. */
describe('export (FR-MD-13)', () => {
  it('names the file after the title, without characters a file name cannot have', () => {
    expect(exportFileName('Deploy guide', 'pdf')).toBe('Deploy guide.pdf');
    expect(exportFileName('A/B: "x" <y>?', 'html')).toBe('A B x y.html');
    expect(exportFileName('  ...  ', 'pdf')).toBe('Export.pdf');
  });

  it('takes a node and every page below it in tree order, with their depth', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const tree = await vi.waitFor(() => {
      const t = services.workspace.tree.get();
      if (!t) throw new Error('no tree yet');
      return t;
    });
    const root = tree.nodes.get(tree.rootId)!;
    const all = pagesOfNode(tree, root);
    expect(all[0]).toMatchObject({ path: 'docs/README.md', depth: 0 });
    expect(all.length).toBe(tree.pageCount);
    const guides = [...tree.nodes.values()].find((n) => n.path === 'docs/guides')!;
    expect(pagesOfNode(tree, guides).map((p) => [p.title, p.depth])).toEqual([
      ['Deploy to production', 0],
      ['Local development', 0],
      ['Testing', 0],
    ]);
    const arch = [...tree.nodes.values()].find((n) => n.title === 'Architecture')!;
    expect(pagesOfNode(tree, arch).map((p) => p.depth)).toEqual([0, 1, 1, 1]);
    // Labels by file name order the children by their names.
    expect(pagesOfNode(tree, guides, 'filename').map((p) => p.path)).toEqual([
      'docs/guides/deploy.md',
      'docs/guides/local-development.md',
      'docs/guides/testing.md',
    ]);
  });

  it('builds the page as the app renders it, styles inline with their light colours', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const doc = await buildPagesDocument(services, {
      title: 'Deploy to production',
      pages: [{ path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 0 }],
    });
    expect(doc.title).toBe('Deploy to production');
    expect(doc.html).toContain('<title>Deploy to production</title>');
    expect(doc.html).not.toContain('light-dark(');
    expect(doc.html).not.toContain('@import');
    const parsed = new DOMParser().parseFromString(doc.html, 'text/html');
    expect(parsed.querySelector('section.ge-export-page h1')).not.toBeNull();
    // Every picture is inside the file.
    for (const img of parsed.querySelectorAll('img')) expect(img.getAttribute('src') ?? '').toMatch(/^(data:|https:)/);
  });
});
