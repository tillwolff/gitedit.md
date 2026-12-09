import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import { parseLocation, setOverlay, useLocation } from '../router';
import { UnusedFiles } from './UnusedFiles';
import { useStructureStore } from '../dialogs/structure/store';

// Interaction tests run many react-aria presses; the default 5 s is tight when every project runs in parallel.
vi.setConfig({ testTimeout: 20_000 });

const DEPLOY = 'docs/guides/deploy.md';

/** Like the OverlayHost: the dialog exists while the URL says `overlay=unused-files`. */
function Host() {
  const { overlay, overlayParams } = useLocation();
  return overlay === 'unused-files' ? <UnusedFiles folder={overlayParams['folder'] ?? null} onClose={() => setOverlay(null)} /> : null;
}

function mount(o: { seed?: boolean; folder?: string } = {}): MockAppServices {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0, seedUnusedFiles: o.seed ?? true });
  const folder = o.folder ? `&o.folder=${encodeURIComponent(o.folder)}` : '';
  history.replaceState(null, '', `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read&overlay=unused-files${folder}`);
  render(
    <ServicesProvider services={services}>
      <Host />
    </ServicesProvider>,
  );
  return services;
}

const loc = () => parseLocation(location.hash);
const dialog = () => screen.findByRole('dialog', { name: 'Unused files' });
const rows = (d: HTMLElement) => within(within(d).getByRole('list', { name: 'Unused files' })).getAllByRole('listitem');
const box = (d: HTMLElement, name: string) => within(d).getByRole('checkbox', { name }) as HTMLInputElement;

afterEach(() => cleanup());

describe('Unused files (FR-ASSET-09)', () => {
  it('lists every file of the docs root no page links to, all but diagrams ticked, with folder and size', async () => {
    mount();
    const d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    expect(within(d).getByText('docs/', { selector: '.ge-mono' })).toBeTruthy();
    expect(rows(d).map((r) => r.textContent)).toEqual([
      'overview-2024.pngarchitecture/diagrams/403 KB',
      'sketch.drawio.svgarchitecture/diagrams/24 KB',
      'pipeline-old.pngguides/deploy.assets/139 KB',
      'pipeline.pngguides/deploy.assets/84 KB',
      'screenshot-2026-03-14.pngguides/1.1 MB',
      'incident-timeline.pdfrunbooks/94 KB',
    ]);
    // The diagram on the architecture page and the deploy page's links are used: not listed.
    expect(within(d).queryByText('overview.drawio.svg')).toBeNull();
    // A diagram may be a document of its own (New diagram): it starts unticked.
    expect(box(d, 'sketch.drawio.svg, architecture/diagrams/').checked).toBe(false);
    expect(box(d, 'pipeline.png, guides/deploy.assets/').checked).toBe(true);
    expect(box(d, '6 files · 1.9 MB').checked).toBe(false);
    expect(within(d).getByText('5 files selected · 1.9 MB')).toBeTruthy();
    expect(within(d).getByText(/Only links in pages count/)).toBeTruthy();
    expect(within(d).getByRole('button', { name: 'Delete 5 files' }).hasAttribute('disabled')).toBe(false);
  });

  it('unticked files stay; Delete removes the others in one change and closes', async () => {
    const user = userEvent.setup();
    const services = mount();
    const d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    await user.click(box(d, 'incident-timeline.pdf, runbooks/'));
    await user.click(box(d, 'overview-2024.png, architecture/diagrams/'));
    expect(box(d, '6 files · 1.9 MB').indeterminate).toBe(true);
    expect(within(d).getByText('3 files selected · 1.4 MB')).toBeTruthy();
    const applied = vi.spyOn(services.workspace, 'apply');
    await user.click(within(d).getByRole('button', { name: 'Delete 3 files' }));
    await waitFor(() => expect(loc().overlay).toBeNull());
    await waitFor(() => expect(applied).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(services.workspace.tree.get()!.nodes.has('docs/guides/screenshot-2026-03-14.png')).toBe(false));
    const tree = services.workspace.tree.get()!;
    expect(tree.nodes.has('docs/guides/screenshot-2026-03-14.png')).toBe(false);
    expect(tree.nodes.has('docs/guides/deploy.assets/pipeline-old.png')).toBe(false);
    expect(tree.nodes.has('docs/guides/deploy.assets/pipeline.png')).toBe(false);
    expect(tree.nodes.has('docs/runbooks/incident-timeline.pdf')).toBe(true);
    expect((await services.workspace.unusedFiles()).files.map((f) => f.name)).toEqual(['overview-2024.png', 'sketch.drawio.svg', 'incident-timeline.pdf']);
  });

  it('Select all unticks and ticks every file; with none selected Delete is off', async () => {
    const user = userEvent.setup();
    mount();
    const d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    // Mixed (the diagram is unticked): a press ticks every file, the next unticks them all.
    await user.click(box(d, '6 files · 1.9 MB'));
    expect(rows(d).every((r) => (within(r).getByRole('checkbox') as HTMLInputElement).checked)).toBe(true);
    expect(within(d).getByRole('button', { name: 'Delete 6 files' })).toBeTruthy();
    await user.click(box(d, '6 files · 1.9 MB'));
    expect(rows(d).every((r) => !(within(r).getByRole('checkbox') as HTMLInputElement).checked)).toBe(true);
    expect(within(d).getByRole('button', { name: 'Delete' }).hasAttribute('disabled')).toBe(true);
  });

  it('a folder lists only its files; a folder without unused files says so', async () => {
    mount({ folder: 'docs/guides' });
    let d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    expect(within(d).getByText('guides/', { selector: '.ge-unused__lead .ge-mono' })).toBeTruthy();
    expect(rows(d).map((r) => within(r).getByText(/\.png$/).textContent)).toEqual(['pipeline-old.png', 'pipeline.png', 'screenshot-2026-03-14.png']);
    cleanup();
    mount({ folder: 'docs/architecture', seed: false });
    d = await dialog();
    expect(await within(d).findByText(/is used by a page\./)).toBeTruthy();
    expect(d.textContent).toContain('Every file in architecture/ is used by a page.');
    expect(within(d).getByRole('button', { name: 'Delete' }).hasAttribute('disabled')).toBe(true);
  });

  it('a file that a page starts to show leaves the list', async () => {
    const services = mount();
    const d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    const session = await services.pages.openEditor(DEPLOY);
    const text = session.initial.text;
    act(() => session.update({ edits: [{ from: 0, to: 0, insert: '![](screenshot-2026-03-14.png)\n\n' }], text: `![](screenshot-2026-03-14.png)\n\n${text}` }));
    await session.flush();
    // The tree changes with the write (status): the report asks again.
    await waitFor(() => expect(within(d).queryByText('screenshot-2026-03-14.png')).toBeNull());
    expect(rows(d)).toHaveLength(5);
  });

  it('a file that appears while the report is open starts unticked', async () => {
    const services = mount();
    const d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    const plan = await services.workspace.plan({ kind: 'insertAsset', page: DEPLOY, fileName: 'fresh.png', bytes: new Uint8Array([1, 2, 3]) });
    await services.workspace.apply(plan.id);
    const fresh = await within(d).findByRole('checkbox', { name: /^fresh\.png, / });
    expect((fresh as HTMLInputElement).checked).toBe(false);
    expect(within(d).getByRole('button', { name: 'Delete 5 files' })).toBeTruthy();
  });

  it('a file a page linked since the list was made is not deleted without the preview naming the link', async () => {
    const user = userEvent.setup();
    const services = mount();
    const d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    const plan = services.workspace.plan.bind(services.workspace);
    // The plan reads the pages as they are now: one of them links a ticked file.
    vi.spyOn(services.workspace, 'plan').mockImplementation(async (request) => ({
      ...(await plan(request)),
      warnings: [{ code: 'broken-links', message: '1 page links to these files; those links will break.' }],
    }));
    const applied = vi.spyOn(services.workspace, 'apply');
    await user.click(within(d).getByRole('button', { name: 'Delete 5 files' }));
    await waitFor(() => expect(loc().overlay).toBeNull());
    await waitFor(() => expect(useStructureStore.getState().dialog?.kind).toBe('preview'));
    expect(applied).not.toHaveBeenCalled();
  });

  it('the eye button opens the file and closes the report', async () => {
    const user = userEvent.setup();
    mount();
    const d = await dialog();
    await within(d).findByRole('list', { name: 'Unused files' });
    await user.click(within(d).getByRole('button', { name: 'Open incident-timeline.pdf' }));
    await waitFor(() => expect(loc().route).toEqual({ screen: 'file', path: 'docs/runbooks/incident-timeline.pdf' }));
    expect(loc().overlay).toBeNull();
  });
});
