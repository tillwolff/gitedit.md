import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenderResult } from '@gitedit/render';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { renderMock } from '../services/mock/render';
import { DEPLOY_MD } from '../services/mock/data/pages';
import { parseLocation } from '../router';
import { normalizeRenderResult, Rendered } from './Rendered';
import type { AppServices } from '../services/types';
import { AssetVersionStore, assetToken, versionedAssetUrl } from '../services/assetVersions';
import { diagramEditorPool } from '../diagrams/editorPool';

const PATH = 'docs/guides/deploy.md';
const assetUrl = (p: string) => `gitedit-asset://repo/worktree/${p}`;

function result(markdown: string, path = PATH): RenderResult {
  return renderMock(path, markdown);
}

describe('normalizeRenderResult (fixture HTML → pipeline markup contract)', () => {
  it('turns Mermaid blocks into figures with escaped source and the board caption (FR-MD-04)', () => {
    const r = normalizeRenderResult(result(DEPLOY_MD), { path: PATH, assetUrl });
    const block = r.blocks.find((b) => b.mermaid)!;
    expect(block.html).toContain('<figure class="ge-mermaid" aria-label="Mermaid diagram" data-mermaid=""');
    expect(block.html).toContain('merge[Merge to main] --&gt; build[Build &amp; test]');
    expect(block.html).toContain('<figcaption class="ge-mermaid__caption">mermaid · drag to pan · Ctrl + scroll to zoom</figcaption>');
  });

  it('gives code blocks the language label and Copy button (FR-MD-06), also inside list items', () => {
    const r = normalizeRenderResult(result(DEPLOY_MD), { path: PATH, assetUrl });
    const list = r.blocks.find((b) => b.html.includes('git tag'))!;
    expect(list.html).toContain('<div class="ge-code" data-lang="bash"><div class="ge-code__header"><span class="ge-code__lang">bash</span>');
    expect(list.html).toContain('aria-label="Copy code"');
    expect(list.html).toContain('<span class="ge-code__copy-label">Copy</span>');
  });

  it('adds the alert icon and resolves relative images through assetUrl (FR-MD-02, FR-MD-08)', () => {
    const r = normalizeRenderResult(result('> [!WARNING]\n> Careful.\n\n![Pipeline](deploy.assets/pipeline%20v2.png "t") ![x](https://example.com/a.png)\n'), {
      path: PATH,
      assetUrl,
    });
    expect(r.blocks[0]!.html).toMatch(/class="ge-alert__title"><svg class="ge-alert__icon"/);
    const img = r.blocks[1]!.html;
    expect(img).toContain(
      'src="gitedit-asset://repo/worktree/docs/guides/deploy.assets/pipeline v2.png" data-asset-path="docs/guides/deploy.assets/pipeline v2.png"',
    );
    expect(img).toContain('src="https://example.com/a.png"');
  });

  it('leaves pipeline output alone and returns the same object', () => {
    const pipeline: RenderResult = {
      ...result('x'),
      blocks: [
        {
          key: 'a',
          kind: 'code',
          from: 0,
          to: 1,
          html: '<div class="ge-code"><div class="ge-code__header"></div><pre class="shiki"><code>x</code></pre></div>',
        },
        { key: 'b', kind: 'paragraph', from: 2, to: 3, html: '<p><img src="gitedit-asset://r/worktree/a.png" data-asset-path="a.png"></p>' },
      ],
    };
    expect(normalizeRenderResult(pipeline, { path: PATH, assetUrl })).toBe(pipeline);
  });
});

describe('Rendered (commitBlocks through Trusted Types, links FR-MD-07)', () => {
  beforeEach(() => {
    location.hash = '#/page?path=docs%2Fguides%2Fdeploy.md&mode=read';
  });
  afterEach(() => cleanup());

  it('commits the blocks, copies code through services, and renders Mermaid through pages.renderMermaid', async () => {
    const services = createMockServices({ startWithRepository: true });
    const copy = vi.spyOn(services.system, 'copyText');
    const mermaid = vi.spyOn(services.pages, 'renderMermaid');
    const { container } = render(
      <ServicesProvider services={services}>
        <Rendered result={result(DEPLOY_MD)} />
      </ServicesProvider>,
    );
    const root = container.querySelector('.ge-markdown')!;
    expect(root.querySelectorAll('.ge-block').length).toBeGreaterThan(10);
    expect(root.querySelector('h1')!.textContent).toBe('Deploy to production');
    fireEvent.click(root.querySelector('.ge-code__copy')!);
    await waitFor(() => expect(copy).toHaveBeenCalledWith('git tag -a v2.14.0 -m "Release 2.14.0"\ngit push origin v2.14.0\n'));
    await waitFor(() => expect(mermaid).toHaveBeenCalled());
    expect(mermaid.mock.calls[0]![0].source).toContain('flowchart LR');
    expect(root.querySelector('[role="toolbar"][aria-label="Diagram zoom"]')).not.toBeNull();
  });

  it('navigates relative page links in-app and opens external links in the system browser', async () => {
    const services = createMockServices({ startWithRepository: true });
    const open = vi.spyOn(services.system, 'openExternal').mockResolvedValue();
    const { container } = render(
      <ServicesProvider services={services}>
        <Rendered
          result={result('See [hotfix](../runbooks/incident-response.md#hotfixes), [site](https://example.com/x) and [mail](javascript:alert(1)).\n')}
        />
      </ServicesProvider>,
    );
    const links = container.querySelectorAll('a');
    fireEvent.click(links[0]!);
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'page', path: 'docs/runbooks/incident-response.md', anchor: 'hotfixes' }));
    fireEvent.click(links[1]!);
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.com/x'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens links to other files read-only in the app: the File screen, diagrams in the diagram viewer (D-40)', async () => {
    const services = createMockServices({ startWithRepository: true, sampleFiles: true });
    const reveal = vi.spyOn(services.system, 'revealInFileManager');
    const { container } = render(
      <ServicesProvider services={services}>
        <Rendered
          result={result(
            'The [report](q3-review.assets/q3-report.pdf) and the [overview](../architecture/diagrams/overview.drawio.svg).\n',
            'docs/reports/q3-review.md',
          )}
        />
      </ServicesProvider>,
    );
    const links = container.querySelectorAll('a');
    fireEvent.click(links[0]!);
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'file', path: 'docs/reports/q3-review.assets/q3-report.pdf' }));
    fireEvent.click(links[1]!);
    await waitFor(() => expect(parseLocation(location.hash).route).toEqual({ screen: 'diagram', path: 'docs/architecture/diagrams/overview.drawio.svg' }));
    expect(reveal).not.toHaveBeenCalled();
  });

  it('starts the diagram editor when the pointer reaches a diagram of the working tree where it boots on intent (T26)', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, drawioBase: '/__drawio/31.5.3/', drawioIsolated: false });
    const pool = diagramEditorPool(services)!;
    const warmUp = vi.spyOn(pool, 'warmUp').mockImplementation(() => {});
    await waitFor(() => expect(services.workspace.tree.get()).toBeTruthy());
    const markdown = '![Overview](../architecture/overview.drawio.svg) ![Pipeline](deploy.assets/pipeline.png)\n';
    const view = (rev: string | null) =>
      render(
        <ServicesProvider services={services}>
          <Rendered result={result(markdown)} viewDiagrams rev={rev} />
        </ServicesProvider>,
      );
    const over = (el: Element, pointerType: string) => {
      const ev = new MouseEvent('pointerover', { bubbles: true });
      Object.defineProperty(ev, 'pointerType', { value: pointerType });
      el.dispatchEvent(ev);
    };
    const old = view('abc1234');
    over(old.container.querySelector('img[data-asset-path$=".drawio.svg"]')!, 'mouse');
    old.unmount();
    const { container } = view(null);
    over(container.querySelector('img[data-asset-path$=".png"]')!, 'mouse');
    over(container.querySelector('img[data-asset-path$=".drawio.svg"]')!, 'touch');
    expect(warmUp).not.toHaveBeenCalled();
    over(container.querySelector('img[data-asset-path$=".drawio.svg"]')!, 'mouse');
    expect(warmUp).toHaveBeenCalledTimes(1);
  });

  it('scrolls to a target anchor once per target object', async () => {
    const services = createMockServices({ startWithRepository: true });
    const r = result(DEPLOY_MD);
    const scroll = vi.fn();
    const proto = HTMLElement.prototype as unknown as { scrollIntoView: unknown };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = scroll;
    try {
      const target = { anchor: 'deploy-steps' };
      const view = render(
        <ServicesProvider services={services}>
          <Rendered result={r} target={target} />
        </ServicesProvider>,
      );
      await waitFor(() => expect(scroll).toHaveBeenCalled());
      const calls = scroll.mock.calls.length;
      view.rerender(
        <ServicesProvider services={services}>
          <Rendered result={r} target={target} />
        </ServicesProvider>,
      );
      expect(scroll.mock.calls.length).toBe(calls);
      expect((scroll.mock.contexts[0] as HTMLElement).id).toBe('deploy-steps');
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it('scrolls to the target again when a new result replaces its blocks, until the user scrolls (FR-MD-07)', async () => {
    // Regression: right after a navigation the page view is read again; its commit replaced the heading the target had
    // scrolled to, the page dropped to the top, and the target (applied once per object) was not applied again.
    const services = createMockServices({ startWithRepository: true });
    const r = result(DEPLOY_MD);
    const rekeyed = (suffix: string): RenderResult => ({ ...r, blocks: r.blocks.map((b) => ({ ...b, key: `${b.key}${suffix}` })) });
    const scroll = vi.fn();
    const proto = HTMLElement.prototype as unknown as { scrollIntoView: unknown };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = scroll;
    try {
      const target = { anchor: 'deploy-steps' };
      const tree = (res: RenderResult) => (
        <ServicesProvider services={services}>
          <Rendered result={res} target={target} />
        </ServicesProvider>
      );
      const view = render(tree(r));
      await waitFor(() => expect(scroll).toHaveBeenCalled());
      const first = scroll.mock.contexts[0] as HTMLElement;
      view.rerender(tree(rekeyed('-2')));
      expect(first.isConnected).toBe(false);
      const again = scroll.mock.contexts.at(-1) as HTMLElement;
      expect(again).not.toBe(first);
      expect([again.id, again.isConnected]).toEqual(['deploy-steps', true]);
      // The user scrolls: a later commit leaves the position to them.
      fireEvent.wheel(view.container);
      const calls = scroll.mock.calls.length;
      view.rerender(tree(rekeyed('-3')));
      expect(scroll.mock.calls.length).toBe(calls);
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it('shows the new picture of an image whose file changed: its blocks stay, its src gets the new URL (FR-REPO-09)', async () => {
    // Regression (Windows report): an image changed on disk kept its URL, and the browser kept showing the picture it
    // had loaded, in Read and above all in diffs, whose blocks do not change when only an image does.
    const base = createMockServices({ startWithRepository: true });
    const versions = new AssetVersionStore();
    const services: AppServices = {
      ...base,
      pages: {
        ...base.pages,
        assetVersions: versions.value,
        assetUrl: (p, rev) => versionedAssetUrl(`gitedit-asset://repo/${rev ?? 'worktree'}/${p}`, assetToken(versions.get(), p, rev ?? null)),
      },
    };
    const md = '# Page\n\n![Shot](shot.png)\n\n![Other](other.png)\n';
    const view = render(
      <ServicesProvider services={services}>
        <Rendered result={result(md)} />
        <Rendered result={result(md)} rev=":" />
      </ServicesProvider>,
    );
    const [worktree, index] = [...view.container.querySelectorAll('.ge-markdown')];
    const src = (root: Element | undefined, name: string) => root!.querySelector(`img[data-asset-path="docs/guides/${name}"]`)!.getAttribute('src');
    const shot = worktree!.querySelector('img[data-asset-path="docs/guides/shot.png"]');
    expect(src(worktree, 'shot.png')).toBe('gitedit-asset://repo/worktree/docs/guides/shot.png');

    act(() => versions.files(['docs/guides/shot.png']));
    expect(src(worktree, 'shot.png')).toMatch(/^gitedit-asset:\/\/repo\/worktree\/docs\/guides\/shot\.png\?v=[a-z0-9]+$/);
    // The same element (the block was not committed again), the other image as it was, the index side untouched.
    expect(worktree!.querySelector('img[data-asset-path="docs/guides/shot.png"]')).toBe(shot);
    expect(src(worktree, 'other.png')).toBe('gitedit-asset://repo/worktree/docs/guides/other.png');
    expect(src(index, 'shot.png')).toBe('gitedit-asset://repo/:/docs/guides/shot.png');

    // The index moved (a stage, a commit): the old side of a diff loads it again.
    act(() => versions.revs());
    expect(src(index, 'shot.png')).toMatch(/^gitedit-asset:\/\/repo\/:\/docs\/guides\/shot\.png\?v=[a-z0-9]+$/);
    // Files changed without names (a checkout): every working-tree image.
    act(() => versions.worktree());
    expect(src(worktree, 'other.png')).toMatch(/\?v=[a-z0-9]+$/);
  });
});
