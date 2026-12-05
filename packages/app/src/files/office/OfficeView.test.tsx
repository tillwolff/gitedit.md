import { act, cleanup, configure, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { createMockServices } from '../../services/mock/index';
import type { FilePreviewView } from '../../services/types';
import type { OfficeHandlers, OfficeShowRequest, OfficeSlot, OfficeViewerHost } from './host';
import { FileView } from '../FileView';

vi.setConfig({ testTimeout: 20_000 });
// The files are converted in-thread (mammoth, the Excel reader): with every test file running at once that can take
// longer than testing-library's default second.
configure({ asyncUtilTimeout: 10_000 });

/** A stand-in for the frame pool: records what the view asks for and lets the test play the frame. */
const fake = vi.hoisted(() => {
  const state: {
    acquired: { parent: HTMLElement; key: string }[];
    shows: { req: OfficeShowRequest; handlers: OfficeHandlers }[];
    zooms: unknown[];
    scrolls: number[];
    released: number;
  } = { acquired: [], shows: [], zooms: [], scrolls: [], released: 0 };
  return state;
});

vi.mock('./host', () => ({
  officeViewerHost: (): OfficeViewerHost => ({
    acquire(parent, key): OfficeSlot {
      fake.acquired.push({ parent, key });
      return {
        show: (req, handlers) => void fake.shows.push({ req, handlers }),
        zoom: (z) => void fake.zooms.push(z),
        scroll: (r) => void fake.scrolls.push(r),
        release: () => void fake.released++,
      };
    },
    dispose() {},
  }),
}));

const ASSETS = 'docs/reports/q3-review.assets';

async function mount(path: string) {
  const services = createMockServices({ startWithRepository: true, latencyMs: 0, sampleFiles: true, officeViewerUrl: '/__office/index.html' });
  const view: FilePreviewView = await services.files.preview({ path, rev: null });
  const r = render(
    <ServicesProvider services={services}>
      <FileView view={view} variant="page" />
    </ServicesProvider>,
  );
  return { services, view, ...r };
}

beforeEach(() => {
  fake.acquired.length = 0;
  fake.shows.length = 0;
  fake.zooms.length = 0;
  fake.scrolls.length = 0;
  fake.released = 0;
});
afterEach(() => cleanup());

describe('the Word and PowerPoint viewer frame (D-40)', () => {
  it('lends a frame for the content key and shows its progress, then the page count', async () => {
    const { view } = await mount(`${ASSETS}/kickoff.pptx`);
    await waitFor(() => expect(fake.shows).toHaveLength(1));
    const { req, handlers } = fake.shows[0]!;
    expect(view.content.kind).toBe('office');
    expect(req).toMatchObject({ format: 'pptx', name: 'kickoff.pptx', key: view.content.kind === 'office' ? view.content.key : '' });
    expect(fake.acquired[0]!.key).toBe(req.key);
    // The loading state waits a moment (a kept document shows at once), then says what the frame does.
    expect(screen.queryByTestId('file-converting')).toBeNull();
    expect((await screen.findByTestId('file-converting')).textContent).toContain('Starting the viewer');
    act(() => handlers.onProgress({ stage: 'rendering', done: 1, total: 2 }));
    const loading = screen.getByTestId('file-converting');
    expect(loading.textContent).toContain('Showing kickoff.pptx…');
    expect(loading.textContent).toContain('50%');
    expect(within(loading).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
    act(() => handlers.onShown({ pages: 2 }));
    expect(screen.queryByTestId('file-converting')).toBeNull();
    expect(screen.getByRole('toolbar', { name: 'Slides' }).textContent).toContain('2 slides');
  });

  it('zooms through the frame, opens only allowed links, and gives the frame back when it closes', async () => {
    const { services, unmount } = await mount(`${ASSETS}/summary.docx`);
    await waitFor(() => expect(fake.shows).toHaveLength(1));
    const open = vi.spyOn(services.system, 'openExternal').mockResolvedValue();
    const { handlers } = fake.shows[0]!;
    act(() => handlers.onShown({ pages: 3 }));
    expect(screen.getByRole('toolbar', { name: 'Document' }).textContent).toContain('3 pages');
    act(() => screen.getByRole('button', { name: 'Zoom in' }).click());
    expect(fake.zooms.at(-1)).toEqual({ mode: 'percent', percent: 125 });
    handlers.onLink('javascript:alert(1)');
    handlers.onLink('https://example.com/q3');
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.com/q3'));
    expect(open).toHaveBeenCalledTimes(1);
    unmount();
    expect(fake.released).toBe(1);
  });

  it('shows the simple view with the reason when the frame cannot show the file', async () => {
    await mount(`${ASSETS}/summary.docx`);
    await waitFor(() => expect(fake.shows).toHaveLength(1));
    act(() => fake.shows[0]!.handlers.onFailed('This file could not be shown.'));
    const simple = await screen.findByTestId('file-simple');
    expect(simple.textContent).toContain('This file could not be shown. A simple view of the file:');
    expect(await within(simple).findByRole('heading', { name: 'Q3 summary' })).toBeTruthy();
    expect(fake.released).toBe(1);
  });
});
