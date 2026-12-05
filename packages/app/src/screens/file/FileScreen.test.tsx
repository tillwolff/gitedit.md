import { cleanup, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { createMockServices } from '../../services/mock/index';
import { parseLocation } from '../../router';
import { TreeContextMenu } from '../../tree/TreeContextMenu';
import { FileScreen } from './FileScreen';

vi.setConfig({ testTimeout: 20_000 });
// The files are converted in-thread (mammoth, the Excel reader): with every test file running at once that can take
// longer than testing-library's default second.
configure({ asyncUtilTimeout: 10_000 });

// happy-dom has no layout: size the tables' scroll viewports so the virtualizer renders their rows.
const isGrid = (el: HTMLElement) => el.classList?.contains('ge-fp-grid') === true;
const sizes = ['offsetHeight', 'offsetWidth', 'clientHeight'] as const;
const saved = sizes.map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)] as const);
for (const k of sizes)
  Object.defineProperty(HTMLElement.prototype, k, {
    configurable: true,
    get(this: HTMLElement) {
      return isGrid(this) ? (k === 'offsetWidth' ? 900 : 500) : 0;
    },
  });
afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(HTMLElement.prototype, k, d);
    else Reflect.deleteProperty(HTMLElement.prototype, k);
  }
});

const ASSETS = 'docs/reports/q3-review.assets';

function mount(path: string, rev: string | null = null) {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0, sampleFiles: true });
  render(
    <ServicesProvider services={services}>
      <FileScreen path={path} rev={rev} />
    </ServicesProvider>,
  );
  return services;
}

const kind = () => screen.getByTestId('file-kind').textContent;

beforeEach(() => history.replaceState(null, '', '#/file'));
afterEach(() => cleanup());

describe('File screen (FR-ASSET-12, D-40)', () => {
  it('shows a Word document in its simple view where there is no viewer: headings, lists and tables', async () => {
    mount(`${ASSETS}/summary.docx`);
    await screen.findByRole('heading', { name: 'Q3 summary' });
    expect(kind()).toMatch(/^Word document · \d KB/);
    expect(screen.getByRole('heading', { level: 1, name: 'summary.docx' })).toBeTruthy();
    expect(screen.getByText('Support answers within a day')).toBeTruthy();
    expect(screen.getByRole('cell', { name: 'Jonas Brandt' })).toBeTruthy();
    expect(screen.getByText(/Read only/)).toBeTruthy();
  });

  it('hands Word documents to the viewer frame where the shell has one', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, sampleFiles: true, officeViewerUrl: '/__office/index.html' });
    const view = await services.files.preview({ path: `${ASSETS}/summary.docx`, rev: null });
    expect(view.content).toMatchObject({ kind: 'office', format: 'docx', key: expect.stringMatching(/^[0-9a-f]{40}$/) as unknown });
    // The same bytes, the same key: the frame shows what it kept.
    const again = await services.files.preview({ path: `${ASSETS}/summary.docx`, rev: null });
    expect(again.content.kind === 'office' && again.content.key).toBe(view.content.kind === 'office' ? view.content.key : '');
    const old = await services.files.preview({ path: `${ASSETS}/summary.docx`, rev: 'HEAD' });
    expect(old.content.kind === 'office' && old.content.key).not.toBe(again.content.kind === 'office' ? again.content.key : '');
    // When the frame cannot show it: the simple view.
    expect((await services.files.preview({ path: `${ASSETS}/summary.docx`, rev: null }, { simple: true })).content.kind).toBe('document');
  });

  it('shows an older version with its version chip and a way back', async () => {
    mount(`${ASSETS}/summary.docx`, 'HEAD');
    await screen.findByText('Revenue grew 8% over the second quarter.');
    expect(kind()).toContain('Version HEAD');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Current version' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'file', path: `${ASSETS}/summary.docx` });
  });

  it('shows workbook sheets as tables with tabs, numbers and dates as Excel shows them', async () => {
    const user = userEvent.setup();
    mount(`${ASSETS}/budget.xlsx`);
    const table = await screen.findByRole('table', { name: 'budget.xlsx, sheet Budget' });
    expect(kind()).toMatch(/^Excel workbook · 2 sheets · \d KB/);
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((c) => c.textContent),
    ).toEqual(['', 'A', 'B', 'C', 'D']);
    expect(within(table).getByRole('cell', { name: 'Design' })).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'Notes' }));
    const notes = await screen.findByRole('table', { name: 'budget.xlsx, sheet Notes' });
    expect(within(notes).getByRole('cell', { name: '2026-09-26' })).toBeTruthy();
  });

  it('uses the first row of a CSV file as its header', async () => {
    mount(`${ASSETS}/costs.csv`);
    const table = await screen.findByRole('table', { name: 'costs.csv' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((c) => c.textContent),
    ).toEqual(['', 'team', 'month', 'cost']);
    // The header and the five data rows.
    expect(within(table).getAllByRole('row')).toHaveLength(6);
  });

  it('shows a presentation in its simple view where there is no viewer: titles, bullets and notes', async () => {
    mount(`${ASSETS}/kickoff.pptx`);
    const slides = await screen.findByTestId('file-slides');
    expect(kind()).toMatch(/^PowerPoint presentation · 2 slides/);
    const first = within(slides).getByRole('listitem', { name: 'Slide 1: Q4 kickoff' });
    expect(within(first).getByText('Revenue +11%')).toBeTruthy();
    expect(within(first).getByText('Thank the support team.')).toBeTruthy();
  });

  it('highlights code with line numbers and a Copy button', async () => {
    mount(`${ASSETS}/export.json`);
    await waitFor(() => expect(document.querySelector('.ge-fp-code .line')).toBeTruthy());
    expect(kind()).toMatch(/^JSON · 5 lines/);
    expect(document.querySelectorAll('.ge-fp-code .line')).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy();
  });

  it('says why there is no preview, and when a file is gone', async () => {
    mount(`${ASSETS}/raw-data.zip`);
    expect((await screen.findByTestId('file-no-preview')).textContent).toBe('GitEdit has no preview for this kind of file.');
    expect(kind()).toMatch(/^ZIP archive/);
    cleanup();
    mount(`${ASSETS}/nope.pdf`);
    expect((await screen.findByRole('alert')).textContent).toContain('This file is gone');
  });

  it('shows images and PDFs from the file URL, and compares with the previous version', async () => {
    const user = userEvent.setup();
    mount(`${ASSETS}/revenue.svg`);
    const img = await screen.findByTestId('file-image');
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/);
    await user.click(screen.getByRole('button', { name: 'Compare with previous version' }));
    expect(parseLocation(location.hash).route).toEqual({ screen: 'compare', scope: `${ASSETS}/revenue.svg` });
  });

  it('offers no compare for a file that was never committed (FR-DIFF-02)', async () => {
    // Regression: the button opened the compare screen on "kickoff.pptx has no earlier version", which Retry cannot fix.
    const services = mount(`${ASSETS}/kickoff.pptx`);
    await waitFor(() => expect(services.workspace.tree.get()?.nodes.get(`${ASSETS}/kickoff.pptx`)?.status).toBe('A'));
    const compare = screen.getByRole('button', { name: 'Compare with previous version' });
    await waitFor(() => expect(compare.hasAttribute('disabled')).toBe(true));
    await userEvent.setup().click(compare);
    expect(parseLocation(location.hash).route.screen).toBe('file');
  });
});

describe('tree menu of a file (FR-ASSET-12)', () => {
  it('disables "Compare with previous version" for a file that was never committed', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0, sampleFiles: true });
    await waitFor(() => expect(services.workspace.tree.get()?.nodes.get(`${ASSETS}/kickoff.pptx`)).toBeTruthy());
    const tree = services.workspace.tree.get()!;
    const menu = (path: string) => {
      render(
        <ServicesProvider services={services}>
          <TreeContextMenu node={tree.nodes.get(path)!} tree={tree} anchor={{ x: 0, y: 0 }} onClose={() => {}} onRename={() => {}} />
        </ServicesProvider>,
      );
      const item = screen.getByRole('menuitem', { name: 'Compare with previous version' });
      const disabled = item.getAttribute('aria-disabled') === 'true';
      cleanup();
      return disabled;
    };
    expect(menu(`${ASSETS}/kickoff.pptx`)).toBe(true);
    expect(menu(`${ASSETS}/revenue.svg`)).toBe(false);
  });
});
