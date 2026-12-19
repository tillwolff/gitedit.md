import { describe, expect, it, vi } from 'vitest';
import { createMockServices } from '../services/mock/index';
import { structureToasts } from '../dialogs/structure/flow';
import { exportFileName, exportPages, printPages } from './actions';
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
    const { document: doc, skipped } = await buildPagesDocument(services, {
      title: 'Deploy to production',
      pages: [{ path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 0 }],
    });
    expect(skipped).toEqual([]);
    expect(doc.title).toBe('Deploy to production');
    expect(doc.html).toContain('<title>Deploy to production</title>');
    expect(doc.html).not.toContain('light-dark(');
    expect(doc.html).not.toContain('@import');
    const parsed = new DOMParser().parseFromString(doc.html, 'text/html');
    expect(parsed.querySelector('section.ge-export-page h1')).not.toBeNull();
    // Every picture is inside the file.
    for (const img of parsed.querySelectorAll('img')) expect(img.getAttribute('src') ?? '').toMatch(/^(data:|https:)/);
  });

  it('leaves out a page of a folder that cannot be read and names it; fails when no page can be read', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const missing = { path: 'docs/guides/gone.md', title: 'Gone', depth: 1 };
    const deploy = { path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 1 };
    const { document: doc, skipped } = await buildPagesDocument(services, { title: 'Guides', pages: [missing, deploy] });
    expect(skipped).toEqual([missing]);
    const parsed = new DOMParser().parseFromString(doc.html, 'text/html');
    expect(parsed.querySelectorAll('section.ge-export-page')).toHaveLength(1);
    await expect(buildPagesDocument(services, { title: 'Gone', pages: [missing] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('stops when cancelled, and refuses pictures over the budget as too large to export', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const pages = [{ path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 0 }];
    const aborted = new AbortController();
    aborted.abort();
    await expect(buildPagesDocument(services, { title: 'x', pages, signal: aborted.signal })).rejects.toMatchObject({ code: 'CANCELLED' });

    vi.spyOn(services.pages, 'markdown').mockResolvedValue('# Deploy\n\n![Pipeline](pipeline.png)\n');
    vi.spyOn(services.pages, 'assetBytes').mockResolvedValue(new Uint8Array(4096));
    const small = await buildPagesDocument(services, { title: 'x', pages });
    expect(small.document.html).toMatch(/<img[^>]+src="data:image\/png;base64,/);
    await expect(buildPagesDocument(services, { title: 'x', pages, maxImageBytes: 1024 })).rejects.toMatchObject({
      code: 'TOO_LARGE',
      details: { reason: 'export' },
    });
  });

  it('shows that it is working with Cancel; Cancel writes nothing, and a second run meanwhile only asks to wait', async () => {
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const request = { title: 'Deploy to production', pages: [{ path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 0 }] };
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const markdown = services.pages.markdown.bind(services.pages);
    vi.spyOn(services.pages, 'markdown').mockImplementation(async (path) => {
      await gate;
      return markdown(path);
    });
    const first = exportPages(services, request, 'pdf');
    await vi.waitFor(() => expect(structureToasts.visibleToasts.map((t) => t.content.title)).toContain('Exporting “Deploy to production” as PDF…'));
    await printPages(services, request);
    expect(structureToasts.visibleToasts.map((t) => t.content.title)).toContain('Exporting “Deploy to production” as PDF is still running');
    structureToasts.visibleToasts.find((t) => t.content.action?.label === 'Cancel')!.content.action!.onAction();
    release();
    await first;
    expect(services.mock.documents()).toEqual([]);
    const titles = structureToasts.visibleToasts.map((t) => t.content.title);
    expect(titles.some((t) => t.startsWith('Exporting') && t.endsWith('…'))).toBe(false);
    expect(titles.some((t) => t.startsWith('Exported'))).toBe(false);
    // Free again: the next export runs.
    await exportPages(services, request, 'html');
    expect(services.mock.documents().map((d) => d.kind)).toEqual(['saved']);
  });

  it('exports a PDF through the print dialog where the shell saves PDFs from there (the web app, F57)', async () => {
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const documents = services.system.documents!;
    const choose = vi.spyOn(documents, 'chooseExportFile');
    (services.system as { documents?: typeof documents }).documents = Object.assign(Object.create(documents) as typeof documents, { pdf: 'print' as const });
    const request = { title: 'Deploy to production', pages: [{ path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 0 }] };
    await exportPages(services, request, 'pdf');
    expect(choose).not.toHaveBeenCalled();
    expect(services.mock.documents().map((d) => d.kind)).toEqual(['printed']);
    expect(structureToasts.visibleToasts.map((t) => t.content.title)).toContain('Choose “Save as PDF” in the print dialog');
    // HTML is still a file.
    await exportPages(services, request, 'html');
    expect(services.mock.documents().map((d) => d.kind)).toEqual(['printed', 'saved']);
  });

  it('names the pages of a folder export it had to leave out', async () => {
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    await exportPages(
      services,
      {
        title: 'Guides',
        pages: [
          { path: 'docs/guides/deploy.md', title: 'Deploy to production', depth: 0 },
          { path: 'docs/guides/gone.md', title: 'Gone', depth: 1 },
        ],
      },
      'html',
    );
    expect(services.mock.documents()).toHaveLength(1);
    const done = structureToasts.visibleToasts.find((t) => t.content.title === 'Exported “Guides” as HTML');
    expect(done?.content.description).toBe('Guides.html. This page could not be read and was left out: Gone.');
  });
});
