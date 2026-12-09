import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Emitter, GitEditError } from '@gitedit/platform';
import { blankDiagramXml, canonicalDiagramXml, crc32, extractDiagramXml } from '@gitedit/drawio';
import { drawioRequestTimeoutMs } from '@gitedit/drawio/dom';
import { gitBlobOid } from '@gitedit/text';
import { ServicesProvider } from '../services/context';
import { createMockServices, MOCK_REPO, type MockAppServices } from '../services/mock/index';
import { SAMPLE_DIAGRAM_SVG, SAMPLE_DRAFT_XML, SAMPLE_XML } from '../services/mock/diagrams';
import type { DiagramRendererLike } from '../services/diagramRendering';
import type { DiagramDraft } from '../services/types';
import { parseLocation, useLocation } from '../router';
import { CommandLayer } from '../shell/CommandLayer';
import { OverlayHost } from './OverlayHost';
import { RecoveryPrompt } from './recovery/RecoveryPrompt';
import { useRecoveryStore } from './recovery/store';
import { createDiagramFile, createDiagramInEditor, openDiagramEditor, useDiagramStore } from './diagramStore';
import { structureToasts, undoApplied } from '../dialogs/structure/flow';
import { diagramWriteTiming } from './diagramWrites';
import { PageScreen } from '../screens/page/PageScreen';
import { activePageEditor } from '../screens/page/edit/sharedEditor';

/**
 * The diagram editor writes every change to disk (D-36 "Diagrams", Q-39, FR-REPO-09, FR-AI-41) and restores the drafts
 * earlier versions kept (NFR-05, D-28), against the mock services, with draw.io replaced by a fake `DrawioClient` (the
 * protocol is tested in @gitedit/drawio, the real frame in `flows-diagram.spec.ts`) and the hidden render instance by
 * a fake renderer. The write delay is shortened (the queue's timing is tested in `diagramWrites.test.ts`).
 */
const fake = vi.hoisted(() => ({ clients: [] as FakeClientLike[], canonical: { calls: 0 } }));
interface FakeClientLike {
  xml: string;
  loads: string[];
  merges: string[];
  /** Requests a write could ask the open editor for (slow-disk audit: writes ask it for nothing). */
  exports: number;
  xmlReads: number;
  /** Requests to the shim: type, payload and timeout. */
  aiCalls: [string, unknown, number | undefined][];
  change(xml: string, currentPage?: number): void;
  command(command: string): void;
  /** Themes the editor was switched to while open (F24). */
  themes: boolean[];
}

// Counts the main thread's canonical forms (slow-disk audit, finding 25: one per write, none per change).
vi.mock('@gitedit/drawio', async (importOriginal) => {
  const real = await importOriginal<typeof import('@gitedit/drawio')>();
  return {
    ...real,
    canonicalDiagramXml: (xml: string) => {
      fake.canonical.calls++;
      return real.canonicalDiagramXml(xml);
    },
  };
});

vi.mock('@gitedit/drawio/dom', async (importOriginal) => {
  const real = await importOriginal<typeof import('@gitedit/drawio/dom')>();
  class FakeDrawioClient implements FakeClientLike {
    xml = '';
    loads: string[] = [];
    merges: string[] = [];
    exports = 0;
    xmlReads = 0;
    aiCalls: [string, unknown, number | undefined][] = [];
    themes: boolean[] = [];
    readonly #events = new Emitter<{ type: 'change'; xml: string; currentPage?: number } | { type: 'command'; command: string }>();
    readonly iframe = document.createElement('iframe');
    constructor() {
      fake.clients.push(this);
    }
    get events() {
      return this.#events;
    }
    async ready() {}
    async load(xml: string) {
      this.loads.push(xml);
      this.xml = xml;
      return xml;
    }
    // draw.io patches the new version in and reports it as a change (autosave), like any other.
    async merge(xml: string) {
      this.merges.push(xml);
      queueMicrotask(() => this.change(xml));
    }
    async getXml() {
      this.xmlReads++;
      return this.xml;
    }
    async exportSvg() {
      this.exports++;
      return { svg: SAMPLE_DIAGRAM_SVG, xml: this.xml, currentPage: 0 };
    }
    async exportPng() {
      this.exports++;
      return { png: TINY_PNG, xml: this.xml, currentPage: 0 };
    }
    // The shim's AI operations (FR-AI-41): here `patch` takes the whole new diagram, and `prepare` needs nothing.
    async ai(op: string, args?: { xml: string }, timeoutMs?: number) {
      this.aiCalls.push([op, args, timeoutMs]);
      if (op === 'prepare' && args) return args.xml;
      if (op === 'patch' && args) {
        this.change(args.xml);
        return { inserted: 1, updated: 0, removed: 0, selected: 1 };
      }
      return { xml: this.xml, currentPage: null, selection: [], editing: false };
    }
    async setDark(dark: boolean) {
      this.themes.push(dark);
    }
    focus() {}
    dispose() {}
    change(xml: string, currentPage?: number) {
      this.xml = xml;
      this.#events.emit({ type: 'change', xml, ...(currentPage !== undefined ? { currentPage } : {}) });
    }
    command(command: string) {
      this.#events.emit({ type: 'command', command });
    }
  }
  return { ...real, DrawioClient: FakeDrawioClient };
});

vi.setConfig({ testTimeout: 20_000 });

const OVERVIEW = 'docs/architecture/diagrams/overview.drawio.svg';
const DEPLOY = 'docs/guides/deploy.md';
const RENDERED = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>';
const IDLE_MS = 60;
const loc = () => parseLocation(location.hash);
const client = () => fake.clients.at(-1)!;
const editor = () => screen.findByTestId('diagram-editor', {}, { timeout: 5000 });
const edited = (label: string) => SAMPLE_XML.replace('value="API"', `value="${label}"`);
const renamedDb = (label: string) => SAMPLE_XML.replace('value="Database"', `value="${label}"`);
const canonical = (xml: string) => canonicalDiagramXml(xml);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seedOid = () => gitBlobOid(new TextEncoder().encode(SAMPLE_DIAGRAM_SVG));

/** A structurally valid 2×2 PNG (the normalizer reads chunks, never pixels). */
const TINY_PNG = ((): Uint8Array => {
  const chunk = (type: string, data: number[]) => {
    const body = Uint8Array.from([...type].map((c) => c.charCodeAt(0)).concat(data));
    const crc = crc32(body);
    const len = data.length;
    return [len >>> 24, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, ...body, crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255];
  };
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk('IHDR', [0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]),
    ...chunk('IDAT', [0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]),
    ...chunk('IEND', []),
  ]);
})();

/**
 * The hidden render instance, faked: what it rendered (`write`: an image for a write, not cached; else a preview).
 * Previews take `previewDelay.ms` (a large diagram on a slow machine).
 */
const renders: { readonly kind: 'svg' | 'png'; readonly write: boolean; readonly page: number | undefined; readonly xml: string }[] = [];
const previewDelay = { ms: 0 };
/** The next PNG write renders smaller than the diagram (draw.io's canvas limit, B6). */
const pngDownscaled = { next: false };
function renderer(): DiagramRendererLike {
  return {
    renderSvg: async (xml, o) => {
      renders.push({ kind: 'svg', write: o?.cache === false, page: o?.page, xml });
      if (o?.cache !== false && previewDelay.ms > 0) await sleep(previewDelay.ms);
      return { svg: RENDERED.replace('<rect', `<rect data-cells="${(xml.match(/<mxCell /g) ?? []).length}"`), xml };
    },
    renderPng: async (xml, o) => {
      renders.push({ kind: 'png', write: o?.cache === false, page: o?.page, xml });
      return { png: TINY_PNG, xml, ...(pngDownscaled.next ? { downscaled: true as const } : {}) };
    },
    dispose: () => {},
  };
}

/** `draftStorage` holding drafts an earlier version kept (the mock reads it like dev:web's `sessionStorage`). */
function storageWith(drafts: readonly DiagramDraft[]): Pick<Storage, 'getItem' | 'setItem'> {
  const data = new Map<string, string>([
    ['gitedit.mock.diagramDrafts', JSON.stringify(Object.fromEntries(drafts.map((d) => [`${MOCK_REPO.id}\n${d.id}`, d])))],
  ]);
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

function services(o: { seed?: boolean; ai?: boolean; drafts?: readonly DiagramDraft[] } = {}): MockAppServices {
  return createMockServices({
    startWithRepository: true,
    latencyMs: 0,
    drawioBase: '/__drawio/31.5.3/',
    diagramRenderer: renderer(),
    diagramFormat: 'drawio.svg',
    ...(o.seed ? { seedDiagramDrafts: true } : {}),
    ...(o.drafts ? { draftStorage: storageWith(o.drafts) } : {}),
    ...(o.ai ? { ai: { key: true, chat: 'edit' as const } } : {}),
  });
}

function Screen() {
  const { route } = useLocation();
  return <div data-testid={`screen-${route.screen}`} />;
}

function Pages() {
  const { route } = useLocation();
  return route.screen === 'page' ? <PageScreen key={route.path} path={route.path} mode={route.mode} /> : null;
}

function mount(s: MockAppServices, hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`) {
  location.hash = hash;
  return render(
    <ServicesProvider services={s}>
      <CommandLayer />
      <Screen />
      <OverlayHost />
      <RecoveryPrompt />
    </ServicesProvider>,
  );
}

/** Opens the editor on the seed's overview diagram and waits until draw.io loaded it. */
async function openOverview(s: MockAppServices): Promise<HTMLElement> {
  mount(s);
  act(() => openDiagramEditor(OVERVIEW));
  const e = await editor();
  await waitFor(() => expect(client().loads).toHaveLength(1));
  await waitFor(() => expect(e.querySelector('.ge-diagram__frame.is-hidden')).toBeNull());
  return e;
}

/** The SVG file as another app would write it: the seed's image with `xml` embedded. */
async function svgWith(s: MockAppServices, xml: string): Promise<Uint8Array> {
  const file = await s.diagrams.open(OVERVIEW);
  await s.diagrams.save({ path: OVERVIEW, xml, image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid });
  const bytes = dataUrlBytes(s.pages.assetUrl(OVERVIEW));
  // Put the original back; the caller writes `bytes` "from another app" later.
  await s.mock.writeDiagramExternally(OVERVIEW, new TextEncoder().encode(SAMPLE_DIAGRAM_SVG));
  return bytes;
}

function dataUrlBytes(url: string): Uint8Array {
  return Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0));
}

async function diskXml(s: MockAppServices, path = OVERVIEW): Promise<string> {
  return canonical((await extractDiagramXml(dataUrlBytes(s.pages.assetUrl(path)), 'drawio.svg'))!);
}

const keyboard = (keys: string) => userEvent.setup().keyboard(keys);
const modS = (s: MockAppServices) => (s.app.info.os === 'mac' ? '{Meta>}s{/Meta}' : '{Control>}s{/Control}');

beforeEach(() => {
  fake.clients.length = 0;
  renders.length = 0;
  diagramWriteTiming.idleMs = IDLE_MS;
  useDiagramStore.setState({ request: null, inserts: [], unsaved: [] });
  for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
  useRecoveryStore.setState({ owner: null, repoId: null, promptPending: false });
});
afterEach(() => {
  cleanup();
  diagramWriteTiming.idleMs = 1000;
  diagramWriteTiming.slowMs = 400;
  previewDelay.ms = 0;
  pngDownscaled.next = false;
  history.replaceState(null, '', '#/welcome');
});

describe('every change is written to the file (D-36)', () => {
  it('writes shortly after draw.io’s last change, once for several quick changes, against the blob it loaded', async () => {
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    expect(within(e).queryByRole('button', { name: /^Save/ })).toBeNull();
    expect(within(e).queryByRole('button', { name: 'Discard' })).toBeNull();
    act(() => {
      client().change(edited('A'));
      client().change(edited('B'));
      client().change(edited('Gateway'));
    });
    expect(save).not.toHaveBeenCalled();
    await within(e).findByText('Saved to working tree');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toMatchObject({ path: OVERVIEW, expectOid: await seedOid() });
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
    // The next write builds on the blob just written.
    const written = await save.mock.results[0]!.value;
    act(() => client().change(edited('Gateway 2')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0].expectOid).toBe(written.oid);
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Gateway 2'))));
  });

  it('a write that takes long shows "Saving…" until it is done; a quick one shows nothing in between', async () => {
    diagramWriteTiming.slowMs = 30;
    const s = services();
    const real = s.diagrams.save.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      await held;
      return real(request);
    });
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await within(e).findByText('Saving…');
    expect(within(e).queryByText('Saved to working tree')).toBeNull();
    release();
    await within(e).findByText('Saved to working tree');
    expect(within(e).queryByText('Saving…')).toBeNull();
  });

  it('a change undone before it was written writes nothing', async () => {
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    act(() => client().change(SAMPLE_XML));
    await sleep(IDLE_MS * 4);
    expect(save).not.toHaveBeenCalled();
  });

  it('Ctrl/Cmd+S and draw.io’s own save command write at once', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const user = userEvent.setup();
    const s = services();
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    within(e).getByRole('button', { name: 'Close' }).focus();
    await user.keyboard(modS(s));
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Gateway'))));
    act(() => client().change(edited('Cache')));
    await sleep(10);
    act(() => client().command('save'));
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Cache'))));
    expect(loc().overlay).toBe('diagram');
  });

  it('Close writes what is pending, then closes without asking', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const user = userEvent.setup();
    const s = services();
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    await user.click(within(e).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(loc().overlay).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Gateway'))));
  });

  it('Escape and draw.io’s Ctrl/Cmd+W close the same way', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const user = userEvent.setup();
    const s = services();
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    within(e).getByRole('button', { name: 'Close' }).focus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(loc().overlay).toBeNull());
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Gateway'))));

    act(() => openDiagramEditor(OVERVIEW));
    await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    act(() => client().change(edited('Cache')));
    await sleep(10);
    act(() => client().command('close'));
    await waitFor(() => expect(loc().overlay).toBeNull());
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Cache'))));
  });

  it('diagrams.flushWrites writes the pending change now (git operations, window close, quit)', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    await act(() => s.diagrams.flushWrites());
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
  });

  it('a failed write says "Not saved." with the reason; Try again writes it', async () => {
    const user = userEvent.setup();
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValueOnce(new GitEditError('PERMISSION_DENIED', 'The file is read-only.'));
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    const failed = await within(e).findByTestId('diagram-write-error');
    expect(failed.textContent).toContain('Not saved.');
    expect(failed.textContent).toContain('The file is read-only.');
    expect(await diskXml(s)).toBe(await canonical(SAMPLE_XML));
    await user.click(within(failed).getByRole('button', { name: 'Try again' }));
    await within(e).findByText('Saved to working tree');
    expect(within(e).queryByTestId('diagram-write-error')).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
  });

  it('diagrams.flushWrites tries a failed write again (window close, quit, git operations) and rejects when it still fails', async () => {
    // Regression: the writer only flushed the queue, which had nothing pending after a failed write, so closing the
    // window after the lock was gone wrote nothing and said nothing.
    const s = services();
    const locked = () => new GitEditError('LOCKED', 'Another program has the file open.');
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValueOnce(locked());
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await within(e).findByTestId('diagram-write-error');
    expect(save).toHaveBeenCalledTimes(1);
    // The lock is gone by the time the window closes: the write is tried again and succeeds.
    await act(() => s.diagrams.flushWrites());
    expect(save).toHaveBeenCalledTimes(2);
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
    await within(e).findByText('Saved to working tree');
    // Still locked: tried once more, then the caller learns that the diagram is not written (the close guard asks).
    save.mockRejectedValue(locked());
    act(() => client().change(edited('Cache')));
    await within(e).findByTestId('diagram-write-error');
    expect(save).toHaveBeenCalledTimes(3);
    await act(async () => {
      await expect(s.diagrams.flushWrites()).rejects.toMatchObject({ code: 'LOCKED' });
    });
    expect(save).toHaveBeenCalledTimes(4);
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
  });

  it('a failed write undone before the window closes leaves nothing to write: flushWrites resolves', async () => {
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValueOnce(new GitEditError('LOCKED', 'Another program has the file open.'));
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await within(e).findByTestId('diagram-write-error');
    act(() => client().change(SAMPLE_XML));
    await sleep(IDLE_MS * 2);
    await act(() => s.diagrams.flushWrites());
    expect(save).toHaveBeenCalledTimes(1);
    expect(within(e).queryByTestId('diagram-write-error')).toBeNull();
  });

  it('gone without Close while a write runs (a link, history back): the change made during that write is written after it', async () => {
    // Regression: the queue was stopped right after the flush, which dropped the pending change while a write ran.
    const s = services();
    const real = s.diagrams.save.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const save = vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      if (save.mock.calls.length === 1) await held;
      return real(request);
    });
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    act(() => client().change(edited('Cache')));
    await sleep(10);
    act(() => {
      location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    });
    await waitFor(() => expect(screen.queryByTestId('diagram-editor')).toBeNull());
    expect(save).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    const first = await save.mock.results[0]!.value;
    expect(save.mock.calls[1]![0]).toMatchObject({ path: OVERVIEW, expectOid: first.oid });
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Cache'))));
  });

  it('gone without Close while a change on disk is being read: the version on disk stays, the change not written yet is kept (D-38)', async () => {
    // Regression: what draw.io showed when the editor went was written after the reload had taken the version on disk,
    // over it (an agent's edit, a checkout).
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const theirs = await svgWith(s, edited('Theirs'));
    await openOverview(s);
    const save = vi.spyOn(s.diagrams, 'save');
    const real = s.diagrams.open.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const open = vi.spyOn(s.diagrams, 'open').mockImplementation(async (path) => {
      await held;
      return real(path);
    });
    act(() => client().change(edited('Mine')));
    await sleep(10);
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    await waitFor(() => expect(open).toHaveBeenCalled());
    act(() => {
      location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    });
    await waitFor(() => expect(screen.queryByTestId('diagram-editor')).toBeNull());
    release();
    await sleep(200);
    expect(save).not.toHaveBeenCalled();
    expect(await diskXml(s)).toBe(await canonical(edited('Theirs')));
    // Not lost either: kept with "Open again" (D-38).
    expect(structureToasts.visibleToasts.map((t) => t.content.title)).toEqual(['overview.drawio.svg is not saved.']);
  });

  it('gone without Close while a change on disk is being read: draw.io is not touched any more (its frame went back to the pool)', async () => {
    // Regression: the reload merged the version on disk into the frame after the editor had let go of it, so a diagram
    // opened meanwhile in the same warm frame could receive it.
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const theirs = await svgWith(s, edited('Theirs'));
    await openOverview(s);
    const frame = client();
    const real = s.diagrams.open.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const open = vi.spyOn(s.diagrams, 'open').mockImplementation(async (path) => {
      await held;
      return real(path);
    });
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    await waitFor(() => expect(open).toHaveBeenCalled());
    act(() => {
      location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    });
    await waitFor(() => expect(screen.queryByTestId('diagram-editor')).toBeNull());
    const loads = frame.loads.length;
    release();
    await sleep(200);
    expect(frame.merges).toEqual([]);
    expect(frame.loads).toHaveLength(loads);
  });

  it('gone without Close while a write runs: closing the window waits for the change still being written', async () => {
    // Regression: the editor's writer was unregistered when it went, so `diagrams.flushWrites` (window close, quit, git
    // operations) returned while the last change was still on its way to the file.
    const s = services();
    const real = s.diagrams.save.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const save = vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      if (save.mock.calls.length === 1) await held;
      return real(request);
    });
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    act(() => client().change(edited('Cache')));
    await sleep(10);
    act(() => {
      location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    });
    await waitFor(() => expect(screen.queryByTestId('diagram-editor')).toBeNull());
    let flushed = false;
    const flushing = s.diagrams.flushWrites().then(() => (flushed = true));
    await sleep(50);
    expect(flushed).toBe(false);
    release();
    await flushing;
    expect(save).toHaveBeenCalledTimes(2);
    expect(await diskXml(s)).toBe(await canonical(edited('Cache')));
  });

  it('gone without Close while a write that found a newer version reloads: the version on disk stays, the change is kept (D-38)', async () => {
    // Regression: the last write, queued behind the one that runs, was written after that write's reload had taken the
    // version on disk, over it.
    const s = services();
    await openOverview(s);
    // Another app saved without the watcher noticing (the mock's save does not report to open editors).
    const file = await s.diagrams.open(OVERVIEW);
    await s.diagrams.save({ path: OVERVIEW, xml: edited('Theirs'), image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid });
    const save = vi.spyOn(s.diagrams, 'save');
    const real = s.diagrams.open.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const open = vi.spyOn(s.diagrams, 'open').mockImplementation(async (path) => {
      await held;
      return real(path);
    });
    act(() => client().change(edited('Mine')));
    await waitFor(() => expect(open).toHaveBeenCalled());
    await expect(save.mock.results[0]!.value).rejects.toMatchObject({ code: 'CONFLICT' });
    act(() => client().change(edited('Mine 2')));
    await sleep(10);
    act(() => {
      location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    });
    await waitFor(() => expect(screen.queryByTestId('diagram-editor')).toBeNull());
    release();
    await sleep(200);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await diskXml(s)).toBe(await canonical(edited('Theirs')));
    expect(structureToasts.visibleToasts.map((t) => t.content.title)).toEqual(['overview.drawio.svg is not saved.']);
  });

  it('Close after a failed write closes at once and tries the write again after the editor closed', async () => {
    // Before (D-36's first version): Close stayed open once to show why, and waited for the write.
    const user = userEvent.setup();
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValueOnce(new GitEditError('LOCKED', 'Another program has the file open.'));
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await within(e).findByTestId('diagram-write-error');
    await user.click(within(e).getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('diagram-editor')).toBeNull();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Gateway'))));
    expect(structureToasts.visibleToasts).toHaveLength(0);
  });
});

describe('the open editor stays responsive on a slow disk (slow-disk audit, D-36)', () => {
  it('writes ask the open editor for nothing: the image of a .drawio.svg is rendered in the render instance (finding 19)', async () => {
    // Regression: every write exported the image in the open editor's frame, which blocked draw.io for 0.1–0.7 s
    // (300 shapes) after every pause, and asked it for the XML again.
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    const c = client();
    for (const label of ['A', 'B', 'C']) {
      act(() => c.change(edited(label)));
      await waitFor(() => expect(save).toHaveBeenCalledTimes(['A', 'B', 'C'].indexOf(label) + 1));
      await within(e).findByText('Saved to working tree');
    }
    expect(c.exports).toBe(0);
    expect(c.xmlReads).toBe(0);
    // Each write's image: one render of its XML (the first page, D-36 export page), never cached.
    expect(renders.filter((r) => r.write)).toEqual(['A', 'B', 'C'].map((l) => ({ kind: 'svg', write: true, page: 0, xml: edited(l) })));
    expect(save.mock.calls.map(([r]) => [r.xml, r.image, r.imagePage])).toEqual(['A', 'B', 'C'].map((l) => [edited(l), undefined, 0]));
    expect(await diskXml(s)).toBe(await canonical(edited('C')));
    // Closing asks draw.io once for what it shows (no image export).
    act(() => c.change(edited('D')));
    await keyboard('{Escape}');
    await waitFor(() => expect(save).toHaveBeenCalledTimes(4));
    expect(c.exports).toBe(0);
    expect(c.xmlReads).toBe(1);
  });

  it('with the setting "the page open when saving", the image shows the page open at draw.io’s last change', async () => {
    const s = services();
    await s.settings.update({ diagramImagePage: 'current' });
    const save = vi.spyOn(s.diagrams, 'save');
    await openOverview(s);
    act(() => client().change(edited('A'), 1));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].imagePage).toBe(1);
    await waitFor(() => expect(renders.filter((r) => r.write)).toHaveLength(1));
    expect(renders.find((r) => r.write)?.page).toBe(1);
  });

  it('follows a change between light and dark at once, without loading the diagram again (F24, Q-36)', async () => {
    const s = services();
    await s.settings.update({ theme: 'light' });
    await openOverview(s);
    const c = client();
    expect(c.themes).toEqual([]);
    await act(() => s.settings.update({ theme: 'dark' }));
    await waitFor(() => expect(c.themes).toEqual([true]));
    await act(() => s.settings.update({ theme: 'light' }));
    await waitFor(() => expect(c.themes).toEqual([true, false]));
    expect(c.loads).toHaveLength(1);
    expect(fake.clients).toHaveLength(1);
  });

  it('warns when the image of a .drawio.png write is smaller than the diagram, until a write fits again (B6)', async () => {
    const s = services();
    const png = 'docs/architecture/diagrams/big.drawio.png';
    await s.diagrams.createAt({ path: png, xml: SAMPLE_XML, image: TINY_PNG });
    mount(s);
    act(() => openDiagramEditor(png));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    pngDownscaled.next = true;
    act(() => client().change(edited('A')));
    const warning = await within(e).findByTestId('diagram-downscaled');
    expect(warning.textContent).toBe('Image made smaller');
    expect(warning.getAttribute('title')).toContain('.drawio.svg');
    expect(within(e).getByText('Saved to working tree')).toBeTruthy();
    pngDownscaled.next = false;
    act(() => client().change(edited('B')));
    await waitFor(() => expect(within(e).queryByTestId('diagram-downscaled')).toBeNull());
  });

  it('"Image shows" picks the page the image of a multi-page diagram shows, stored in the file, and back (F22)', async () => {
    const s = services();
    const TWO = twoPages(SAMPLE_XML);
    const png = 'docs/architecture/diagrams/two.drawio.png';
    await s.diagrams.createAt({ path: png, xml: TWO, image: TINY_PNG });
    const save = vi.spyOn(s.diagrams, 'save');
    mount(s);
    act(() => openDiagramEditor(png));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    const button = await within(e).findByTestId('diagram-image-page');
    expect(button.getAttribute('aria-label')).toBe('Image shows: Overview');
    const user = userEvent.setup();
    await user.click(button);
    await user.click(await screen.findByRole('menuitemradio', { name: 'Deployment' }));
    // Written at once, without a change in draw.io: the image of that page, the choice in the file.
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({ imagePage: 1, imagePageId: 'deploy' });
    expect(renders.filter((r) => r.write).map((r) => r.page)).toEqual([1]);
    const stored = async () => (await s.diagrams.open(png)).xml;
    expect(await stored()).toContain('gitedit-image-page="deploy"');
    expect(within(e).getByTestId('diagram-image-page').getAttribute('aria-label')).toBe('Image shows: Deployment');
    // Later changes keep showing that page, and keep the choice.
    act(() => client().change(TWO.replace('value="API"', 'value="Gateway"')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ imagePage: 1, imagePageId: 'deploy' });
    expect(await stored()).toContain('gitedit-image-page="deploy"');
    // "Like other diagrams": the export page of the settings again, the choice removed.
    await user.click(within(e).getByTestId('diagram-image-page'));
    await user.click(await screen.findByRole('menuitemradio', { name: /Like other diagrams/ }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(save.mock.calls[2]![0]).toMatchObject({ imagePage: 0, imagePageId: null });
    expect(await stored()).not.toContain('gitedit-image-page');
  });

  it('a page chosen for the image while another program wrote the file is written after the reload takes that version (F22)', async () => {
    const s = services();
    const png = 'docs/architecture/diagrams/two.drawio.png';
    await s.diagrams.createAt({ path: png, xml: twoPages(SAMPLE_XML), image: TINY_PNG });
    mount(s);
    act(() => openDiagramEditor(png));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    // Another app saved without the watcher noticing (the mock's save does not report to open editors).
    const file = await s.diagrams.open(png);
    const theirs = twoPages(SAMPLE_XML.replace('value="Database"', 'value="Postgres"'));
    await s.diagrams.save({ path: png, xml: theirs, image: TINY_PNG, expectOid: file.oid });
    const save = vi.spyOn(s.diagrams, 'save');
    const user = userEvent.setup();
    await user.click(await within(e).findByTestId('diagram-image-page'));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Deployment' }));
    // The write finds the newer version (CONFLICT), the reload takes it, and the choice is written over it.
    await within(e).findByText('Reloaded: changed outside GitEdit.md');
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ imagePage: 1, imagePageId: 'deploy' });
    const stored = (await s.diagrams.open(png)).xml;
    expect(stored).toContain('gitedit-image-page="deploy"');
    expect(stored).toContain('value="Postgres"');
    expect(within(e).getByTestId('diagram-image-page').getAttribute('aria-label')).toBe('Image shows: Deployment');
  });

  it('a diagram kept after a failed write keeps the page chosen for its image: written with it, and Open again shows it (F22)', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const png = 'docs/architecture/diagrams/two.drawio.png';
    await s.diagrams.createAt({ path: png, xml: twoPages(SAMPLE_XML), image: TINY_PNG });
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValue(new GitEditError('LOCKED', 'Another program has the file open.'));
    mount(s);
    act(() => openDiagramEditor(png));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    const user = userEvent.setup();
    await user.click(await within(e).findByTestId('diagram-image-page'));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Deployment' }));
    await within(e).findByTestId('diagram-write-error');
    await keyboard('{Escape}');
    await waitFor(() => expect(useDiagramStore.getState().unsaved).toHaveLength(1));
    expect(useDiagramStore.getState().unsaved[0]).toMatchObject({ imagePage: 1, imagePageId: 'deploy' });
    // Open again: the menu shows the choice, and the write stores it.
    save.mockRestore();
    const save2 = vi.spyOn(s.diagrams, 'save');
    act(() => structureToasts.visibleToasts[0]!.content.action!.onAction());
    const again = await editor();
    await waitFor(() => expect(save2).toHaveBeenCalledTimes(1));
    expect(save2.mock.calls[0]![0]).toMatchObject({ imagePage: 1, imagePageId: 'deploy' });
    expect((await s.diagrams.open(png)).xml).toContain('gitedit-image-page="deploy"');
    expect((await within(again).findByTestId('diagram-image-page')).getAttribute('aria-label')).toBe('Image shows: Deployment');
    await act(() => s.diagrams.flushWrites());
  });

  it('a kept diagram written by diagrams.flushWrites keeps the page chosen for its image (F22)', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const png = 'docs/architecture/diagrams/two.drawio.png';
    await s.diagrams.createAt({ path: png, xml: twoPages(SAMPLE_XML), image: TINY_PNG });
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValue(new GitEditError('LOCKED', 'Another program has the file open.'));
    mount(s);
    act(() => openDiagramEditor(png));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    const user = userEvent.setup();
    await user.click(await within(e).findByTestId('diagram-image-page'));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Deployment' }));
    await within(e).findByTestId('diagram-write-error');
    await keyboard('{Escape}');
    await waitFor(() => expect(useDiagramStore.getState().unsaved).toHaveLength(1));
    save.mockRestore();
    const save2 = vi.spyOn(s.diagrams, 'save');
    await act(() => s.diagrams.flushWrites());
    expect(save2.mock.calls.at(-1)![0]).toMatchObject({ imagePage: 1, imagePageId: 'deploy' });
    expect((await s.diagrams.open(png)).xml).toContain('gitedit-image-page="deploy"');
    expect(useDiagramStore.getState().unsaved).toEqual([]);
  });

  it('shows no "Image shows" menu for a one-page diagram (F22)', async () => {
    const s = services();
    const e = await openOverview(s);
    await within(e).findByTestId('diagram-rename-button');
    expect(within(e).queryByTestId('diagram-image-page')).toBeNull();
  });

  it('a change costs no canonical form of the diagram on the main thread; the write compares once (finding 25)', async () => {
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    await sleep(10);
    fake.canonical.calls = 0;
    act(() => {
      for (let i = 0; i < 10; i++) client().change(edited(`Gateway ${i}`));
    });
    expect(fake.canonical.calls).toBe(0);
    await within(e).findByText('Saved to working tree');
    expect(save).toHaveBeenCalledTimes(1);
    expect(fake.canonical.calls).toBe(1);
  });

  it('Close, Escape and Ctrl/Cmd+W close at once; the write runs on and diagrams.flushWrites waits for it (finding 21)', async () => {
    // Regression: Close waited for the running and the pending write (export + slow disk) before the overlay closed.
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const real = s.diagrams.save.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const save = vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      await held;
      return real(request);
    });
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    await keyboard('{Escape}');
    // Closed before the write even reached the disk.
    expect(screen.queryByTestId('diagram-editor')).toBeNull();
    expect(loc().overlay).toBeNull();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({ path: OVERVIEW, xml: edited('Gateway') });
    let flushed = false;
    const flushing = s.diagrams.flushWrites().then(() => (flushed = true));
    await sleep(50);
    expect(flushed).toBe(false);
    release();
    await flushing;
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
  });

  it('a write that fails after the editor closed keeps the diagram: "… is not saved." with Open again, which writes it (finding 21)', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const readOnly = () => new GitEditError('PERMISSION_DENIED', 'The file is read-only.');
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValue(readOnly());
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    await keyboard('{Escape}');
    expect(screen.queryByTestId('diagram-editor')).toBeNull();
    await waitFor(() => expect(structureToasts.visibleToasts).toHaveLength(1));
    const toast = structureToasts.visibleToasts[0]!.content;
    expect(toast).toMatchObject({ title: 'overview.drawio.svg is not saved.', tone: 'error', action: { label: 'Open again' } });
    expect(toast.description).toContain('The file is read-only.');
    expect(useDiagramStore.getState().unsaved.map((u) => u.xml)).toEqual([edited('Gateway')]);
    // Closing the window: tried once more, still read-only, so the close guard asks.
    await act(async () => {
      await expect(s.diagrams.flushWrites()).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('overview.drawio.svg is not saved.'),
      });
    });
    expect(save).toHaveBeenCalledTimes(2);
    // Writable again: Open again shows the diagram as it was and writes it.
    save.mockRestore();
    act(() => toast.action!.onAction());
    const e = await editor();
    await waitFor(() => expect(client().loads.at(-1)).toBe(edited('Gateway')));
    await within(e).findByText('Saved to working tree');
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
    expect(useDiagramStore.getState().unsaved).toEqual([]);
    await act(() => s.diagrams.flushWrites());
  });

  it('closed while a write runs that then fails: what draw.io shows is written again after it, not lost', async () => {
    const s = services();
    const real = s.diagrams.save.bind(s.diagrams);
    let fail!: () => void;
    const failing = new Promise<void>((_r, reject) => (fail = () => reject(new GitEditError('PERMISSION_DENIED', 'The file is read-only.'))));
    const save = vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      if (save.mock.calls.length === 1) await failing;
      return real(request);
    });
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    // Nothing pending when it closes: only the write that runs.
    await keyboard('{Escape}');
    expect(screen.queryByTestId('diagram-editor')).toBeNull();
    fail();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Gateway'))));
    expect(structureToasts.visibleToasts).toHaveLength(0);
  });

  it('diagrams.flushWrites that began while the closed editor’s last write ran rejects when that write fails (finding 21)', async () => {
    // Regression: the flush waited for that write but resolved when it failed, so closing the window or quitting went
    // ahead and the diagram kept in memory was lost without asking.
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    let fail!: () => void;
    const failing = new Promise<never>((_r, reject) => (fail = () => reject(new GitEditError('PERMISSION_DENIED', 'The file is read-only.'))));
    failing.catch(() => {});
    const save = vi.spyOn(s.diagrams, 'save').mockImplementation(() => failing);
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    await keyboard('{Escape}');
    expect(screen.queryByTestId('diagram-editor')).toBeNull();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    // The window closes (or the app quits) while that write runs.
    const flushing = s.diagrams.flushWrites();
    flushing.catch(() => {});
    await sleep(10);
    fail();
    await act(async () => {
      await expect(flushing).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('overview.drawio.svg is not saved.') });
    });
    // Tried once more before it rejected; the diagram stays kept, with its notification.
    expect(save).toHaveBeenCalledTimes(2);
    expect(useDiagramStore.getState().unsaved.map((u) => u.xml)).toEqual([edited('Gateway')]);
    expect(structureToasts.visibleToasts).toHaveLength(1);
  });

  it('opened again while the closed editor’s last write runs: loads that write, which is no change outside GitEdit.md (finding 21)', async () => {
    // Regression: the new editor read the file before that write landed and loaded the older version; its next write
    // found a newer version (CONFLICT) and offered the user's own last change back as "replaced".
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const real = s.diagrams.save.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const save = vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      if (save.mock.calls.length === 1) await held;
      return real(request);
    });
    await openOverview(s);
    act(() => client().change(edited('Gateway')));
    await sleep(10);
    await keyboard('{Escape}');
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    act(() => openDiagramEditor(OVERVIEW));
    const e = await editor();
    await sleep(30);
    // It waits for that write, saying so.
    expect(within(e).getByText('Starting the diagram editor…')).toBeTruthy();
    expect(client().loads).toEqual([]);
    release();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    expect(await canonical(client().loads[0]!)).toBe(await canonical(edited('Gateway')));
    await waitFor(() => expect(e.querySelector('.ge-diagram__frame.is-hidden')).toBeNull());
    act(() => client().change(edited('Gateway 2')));
    act(() => client().command('save'));
    await within(e).findByText('Saved to working tree');
    expect(save).toHaveBeenCalledTimes(2);
    await expect(save.mock.results[1]!.value).resolves.toMatchObject({ oid: expect.any(String) });
    expect(within(e).queryByTestId('diagram-disk-note')).toBeNull();
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway 2')));
  });

  it('a later editor of the same file replaces what an earlier one kept (one notification, the last diagram)', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    vi.spyOn(s.diagrams, 'save').mockRejectedValue(new GitEditError('PERMISSION_DENIED', 'The file is read-only.'));
    mount(s);
    for (const label of ['One', 'Two']) {
      act(() => openDiagramEditor(OVERVIEW));
      await editor();
      await waitFor(() => expect(client().loads.length).toBeGreaterThan(0));
      await sleep(10);
      act(() => client().change(edited(label)));
      await sleep(10);
      await keyboard('{Escape}');
      await waitFor(() => expect(useDiagramStore.getState().unsaved.map((u) => u.xml)).toEqual([edited(label)]));
    }
    expect(structureToasts.visibleToasts).toHaveLength(1);
  });

  it('"Saving…" stays through back-to-back slow writes and shows "Saved" only once nothing is left (finding 26)', async () => {
    // Regression: the header showed "Saved to working tree" between two slow writes while a change was still pending.
    diagramWriteTiming.slowMs = 30;
    const s = services();
    const real = s.diagrams.save.bind(s.diagrams);
    vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      await sleep(150);
      return real(request);
    });
    const e = await openOverview(s);
    act(() => client().change(edited('A')));
    await within(e).findByText('Saving…');
    // It shows while the user draws: its spinner stands still (an animation delays every frame by one, D-36).
    expect(within(e).getByRole('progressbar', { name: 'Saving' }).classList.contains('is-still')).toBe(true);
    const seen: string[] = [];
    // Changes keep coming while writes run (the user, or an agent's live edits), with short pauses.
    for (let i = 0; i < 6; i++) {
      act(() => client().change(edited(`B${i}`)));
      for (let t = 0; t < 4; t++) {
        await sleep(20);
        seen.push(within(e).queryByTestId('diagram-written') ? 'written' : within(e).queryByTestId('diagram-writing') ? 'saving' : 'none');
      }
    }
    expect(seen.every((x) => x === 'saving')).toBe(true);
    await within(e).findByText('Saved to working tree', {}, { timeout: 3000 });
    expect(await diskXml(s)).toBe(await canonical(edited('B5')));
  });

  it('the page under the editor renders the open plain .drawio again only once the editor closes (findings 20, 36)', async () => {
    // Regression: every write re-rendered the page's picture of the open diagram in the render instance (a draw.io
    // load of the whole diagram), which shared the open editor's process, and re-read every diagram written this session.
    const FLOW = 'docs/guides/flow.drawio';
    const s = services();
    const plan = await s.workspace.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'flow.drawio', bytes: new TextEncoder().encode(SAMPLE_XML) });
    await s.workspace.apply(plan.id);
    s.mock.simulateExternalChange(DEPLOY, `${s.mock.pageText(DEPLOY)}\n![Flow](flow.drawio)\n`);
    location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`;
    render(
      <ServicesProvider services={s}>
        <CommandLayer />
        <Pages />
        <OverlayHost />
      </ServicesProvider>,
    );
    const pictures = () => renders.filter((r) => !r.write).length;
    await waitFor(() => expect(s.diagrams.previews.get().get(FLOW)?.status).toBe('ready'), { timeout: 5000 });
    expect(pictures()).toBe(1);
    const preview = vi.spyOn(s.diagrams, 'preview');
    act(() => openDiagramEditor(FLOW));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    const save = vi.spyOn(s.diagrams, 'save');
    for (const [i, label] of ['A', 'B', 'C'].entries()) {
      act(() => client().change(edited(label)));
      await waitFor(() => expect(save).toHaveBeenCalledTimes(i + 1));
      await within(e).findByText('Saved to working tree');
    }
    await sleep(30);
    // Asked for after each write (the page's version changed), not rendered while the editor holds the file.
    expect(preview.mock.calls.every(([p]) => p === FLOW)).toBe(true);
    expect(pictures()).toBe(1);
    await keyboard('{Escape}');
    await waitFor(() => expect(pictures()).toBe(2));
    expect(renders.filter((r) => !r.write).at(-1)!.xml).toContain('value="C"');
    await sleep(30);
    expect(pictures()).toBe(2);
  });

  it('closed right after a change: the page’s picture of the plain .drawio shows that change, rendered once (findings 20, 21, 36)', async () => {
    // Regression: closing let go of the file before its last write landed, so the picture was rendered from the older
    // version, and the page's ask after that write got the render still running: the change never showed.
    previewDelay.ms = 150;
    const FLOW = 'docs/guides/flow.drawio';
    const s = services();
    const plan = await s.workspace.plan({ kind: 'createFile', folder: 'docs/guides', fileName: 'flow.drawio', bytes: new TextEncoder().encode(SAMPLE_XML) });
    await s.workspace.apply(plan.id);
    s.mock.simulateExternalChange(DEPLOY, `${s.mock.pageText(DEPLOY)}\n![Flow](flow.drawio)\n`);
    location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`;
    render(
      <ServicesProvider services={s}>
        <CommandLayer />
        <Pages />
        <OverlayHost />
      </ServicesProvider>,
    );
    const pictures = () => renders.filter((r) => !r.write);
    await waitFor(() => expect(s.diagrams.previews.get().get(FLOW)?.status).toBe('ready'), { timeout: 5000 });
    expect(pictures()).toHaveLength(1);
    act(() => openDiagramEditor(FLOW));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    const save = vi.spyOn(s.diagrams, 'save');
    act(() => client().change(edited('A')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await within(e).findByText('Saved to working tree');
    act(() => client().change(edited('B')));
    await sleep(10);
    await keyboard('{Escape}');
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(pictures()).toHaveLength(2));
    await sleep(400);
    // Once, at the version that write left.
    expect(pictures()).toHaveLength(2);
    expect(pictures().at(-1)!.xml).toContain('value="B"');
    await waitFor(() => expect(s.diagrams.previews.get().get(FLOW)?.status).toBe('ready'));
  });

  it('a slow write that meets another program’s change to the same shape: the Two versions window asks (finding 24, D-38)', async () => {
    // Regression: with a slow write, everything since the last write gave way to the version on disk, and "Put them
    // back" wrote it over the other program's change.
    const s = services();
    const theirs = await svgWith(s, edited('Theirs'));
    const real = s.diagrams.save.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const save = vi.spyOn(s.diagrams, 'save').mockImplementation(async (request) => {
      if (save.mock.calls.length === 1) await held;
      return real(request);
    });
    await openOverview(s);
    act(() => client().change(edited('Mine')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    act(() => client().change(edited('Mine 2')));
    act(() => client().change(edited('Mine 3')));
    // Another program writes while our write is on its way: our write finds it (CONFLICT), both changed the API box.
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    release();
    const dialog = await screen.findByRole('dialog', { name: 'This diagram changed on disk while you were drawing' });
    expect(within(dialog).getByText('Overlap 1 · Shape “Mine 3”')).toBeTruthy();
    expect(await diskXml(s)).toBe(await canonical(edited('Theirs')));
    await userEvent.setup().click(within(within(dialog).getByRole('group', { name: 'Overlap 1, your version' })).getByRole('checkbox'));
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Save result' }));
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Mine 3'))));
    expect(screen.queryByRole('dialog', { name: /changed on disk/ })).toBeNull();
  });
});

describe('new diagrams are created by their first write (FR-DIO-03, D-36)', () => {
  const NEW = 'docs/guides/flow.drawio.svg';

  it('tree "New diagram": the first change creates the file, its viewer shows behind the editor, later changes write it', async () => {
    const s = services();
    const createAt = vi.spyOn(s.diagrams, 'createAt');
    const save = vi.spyOn(s.diagrams, 'save');
    mount(s);
    act(() => createDiagramFile(NEW, 'drawio.svg'));
    const e = await editor();
    await waitFor(() => expect(client().loads).toEqual([blankDiagramXml()]));
    expect(within(e).getByRole('heading', { name: 'New diagram' })).toBeTruthy();
    act(() => client().change(SAMPLE_XML));
    await waitFor(() => expect(loc()).toMatchObject({ route: { screen: 'diagram', path: NEW }, overlay: 'diagram', overlayParams: { path: NEW } }));
    await within(e).findByRole('heading', { name: 'flow.drawio.svg' });
    expect(createAt).toHaveBeenCalledTimes(1);
    const created = await createAt.mock.results[0]!.value;
    expect(s.workspace.tree.get()!.nodes.get(NEW)?.kind).toBe('asset');
    act(() => client().change(edited('Gateway')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({ path: NEW, expectOid: created.oid });
    expect(createAt).toHaveBeenCalledTimes(1);
    // The same editor, not a new one.
    expect(fake.clients).toHaveLength(1);
  });

  it('closing an untouched new diagram creates nothing (a change undone counts as untouched)', async () => {
    const user = userEvent.setup();
    const s = services();
    const create = vi.spyOn(s.diagrams, 'create');
    mount(s, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`);
    let pending!: Promise<{ readonly markdown: string } | null>;
    act(() => {
      pending = createDiagramInEditor(DEPLOY, 'drawio.svg');
    });
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    act(() => client().change(SAMPLE_XML));
    act(() => client().change(blankDiagramXml()));
    await sleep(IDLE_MS * 3);
    await user.click(within(e).getByRole('button', { name: 'Close' }));
    await expect(pending).resolves.toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(s.workspace.tree.get()!.nodes.has('docs/guides/deploy.assets/diagram.drawio.svg')).toBe(false);
  });

  it('slash menu: the first write stores the file next to the page and inserts it there; later changes write that file', async () => {
    const s = services();
    const create = vi.spyOn(s.diagrams, 'create');
    const save = vi.spyOn(s.diagrams, 'save');
    mount(s, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`);
    let pending!: Promise<{ readonly markdown: string } | null>;
    act(() => {
      pending = createDiagramInEditor(DEPLOY, 'drawio.svg');
    });
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    expect(within(e).getByText('New .drawio.svg file for deploy.md')).toBeTruthy();
    act(() => client().change(SAMPLE_XML));
    await expect(pending).resolves.toEqual({ markdown: '![](deploy.assets/diagram.drawio.svg)' });
    await within(e).findByRole('heading', { name: 'diagram.drawio.svg' });
    expect(loc().overlayParams).toEqual({ path: 'docs/guides/deploy.assets/diagram.drawio.svg' });
    await within(e).findByText('Saved and added to the page');
    act(() => client().change(edited('Gateway')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({ path: 'docs/guides/deploy.assets/diagram.drawio.svg' });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('the diagram changed on disk while open (FR-REPO-09, D-36, D-38)', () => {
  it('loads the version on disk at once, keeping the open page (draw.io merge), and says so; nothing is written back', async () => {
    const s = services();
    const theirs = await svgWith(s, edited('Theirs'));
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    await within(e).findByText('Reloaded: changed outside GitEdit.md');
    expect(client().merges).toHaveLength(1);
    expect(client().loads).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: /changed on disk/ })).toBeNull();
    // draw.io's own report of the merge is no change of the user's.
    await sleep(IDLE_MS * 4);
    expect(save).not.toHaveBeenCalled();
    // The user's next change is written over the new version, and the note goes.
    act(() => client().change(edited('Mine')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].expectOid).toBe(await gitBlobOid(theirs));
    await waitFor(() => expect(within(e).queryByTestId('diagram-disk-note')).toBeNull());
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Mine'))));
  });

  it('a change not written yet and a change on disk to other shapes are combined, shown and written (D-38)', async () => {
    // Regression: the change not written yet gave way to the version on disk.
    diagramWriteTiming.idleMs = 400;
    const s = services();
    const theirs = await svgWith(s, renamedDb('Postgres'));
    const e = await openOverview(s);
    act(() => client().change(edited('Mine')));
    await sleep(10);
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    await within(e).findByText('Combined with a change made outside GitEdit.md');
    expect(screen.queryByRole('dialog', { name: /changed on disk/ })).toBeNull();
    const both = await canonical(edited('Mine').replace('value="Database"', 'value="Postgres"'));
    await waitFor(async () => expect(await canonical(client().xml)).toBe(both));
    await waitFor(async () => expect(await diskXml(s)).toBe(both));
  });

  it('an edit draw.io has not reported yet when the window closes or the app quits is written too', async () => {
    // Regression: draw.io reports a change a moment after it is made; quitting in that moment wrote nothing.
    const s = services();
    await openOverview(s);
    client().xml = edited('Late');
    await s.diagrams.flushWrites();
    expect(await diskXml(s)).toBe(await canonical(edited('Late')));
  });

  it('an edit draw.io has not reported yet when another program writes is the user’s too: combined, not taken over (D-38)', async () => {
    // Regression: draw.io reports a change a moment after it is made; a write by another program in that moment took the
    // version on disk into draw.io over the edit.
    const s = services();
    const theirs = await svgWith(s, renamedDb('Postgres'));
    const e = await openOverview(s);
    client().xml = edited('Mine');
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    await within(e).findByText('Combined with a change made outside GitEdit.md');
    const both = await canonical(edited('Mine').replace('value="Database"', 'value="Postgres"'));
    await waitFor(async () => expect(await diskXml(s)).toBe(both));
  });

  it('a write that finds a newer version (CONFLICT) combines it instead of failing', async () => {
    const s = services();
    const e = await openOverview(s);
    // Another app saved without the watcher noticing (the mock's save does not report to open editors).
    const file = await s.diagrams.open(OVERVIEW);
    await s.diagrams.save({ path: OVERVIEW, xml: renamedDb('Postgres'), image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid });
    act(() => client().change(edited('Mine')));
    await within(e).findByText('Combined with a change made outside GitEdit.md');
    expect(within(e).queryByRole('alert')).toBeNull();
    const both = await canonical(edited('Mine').replace('value="Database"', 'value="Postgres"'));
    await waitFor(async () => expect(await diskXml(s)).toBe(both));
  });

  it('the same shape changed on both sides: the Two versions window asks, in words about the file; nothing is written until Save result (D-38)', async () => {
    diagramWriteTiming.idleMs = 400;
    const user = userEvent.setup();
    const s = services();
    const theirs = await svgWith(s, edited('Theirs').replace('value="Database"', 'value="Postgres"'));
    await openOverview(s);
    act(() => client().change(edited('Mine')));
    await sleep(10);
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    const dialog = await screen.findByRole('dialog', { name: 'This diagram changed on disk while you were drawing' });
    expect(within(dialog).getByText(/no branch or commit is involved/)).toBeTruthy();
    expect(within(dialog).queryByText(/conflict|merge/i)).toBeNull();
    expect(within(dialog).getByRole('region', { name: 'Yours' })).toBeTruthy();
    expect(within(dialog).getByRole('region', { name: 'On disk' })).toBeTruthy();
    expect(within(dialog).getByText('1 of 1 overlap left')).toBeTruthy();
    expect(within(dialog).getByText('Overlap 1 · Shape “Mine”')).toBeTruthy();
    // Both versions of the page are drawn, with the other program's other change (the database) in both.
    await waitFor(() => expect(within(dialog).getAllByRole('img').length).toBeGreaterThanOrEqual(3));
    // Nothing written meanwhile; closing the window, quitting and git operations learn why.
    await sleep(800);
    expect(await diskXml(s)).toBe(await canonical(edited('Theirs').replace('value="Database"', 'value="Postgres"')));
    await expect(s.diagrams.flushWrites()).rejects.toMatchObject({ code: 'CONFLICT' });
    // Escape does not close the editor behind it.
    await keyboard('{Escape}');
    expect(screen.getByTestId('diagram-editor')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Save result' })).toHaveProperty('disabled', true);
    await user.click(within(within(dialog).getByRole('group', { name: 'Overlap 1, version on disk' })).getByRole('checkbox'));
    expect(within(dialog).getByText('Overlap 1 decided · kept the version on disk')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Save result' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /changed on disk/ })).toBeNull());
    const result = await canonical(edited('Theirs').replace('value="Database"', 'value="Postgres"'));
    expect(await canonical(client().xml)).toBe(result);
    await s.diagrams.flushWrites();
    expect(await diskXml(s)).toBe(result);
  });

  it('the file changes again while the user chooses: the window says so, and asks once more where it meets the chosen shape (D-38)', async () => {
    diagramWriteTiming.idleMs = 400;
    const user = userEvent.setup();
    const s = services();
    const theirs = await svgWith(s, edited('Theirs'));
    const newer = await svgWith(s, edited('Theirs again'));
    await openOverview(s);
    act(() => client().change(edited('Mine')));
    await sleep(10);
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    const dialog = await screen.findByRole('dialog', { name: 'This diagram changed on disk while you were drawing' });
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, newer));
    expect(await within(dialog).findByText(/The file changed on disk again meanwhile/)).toBeTruthy();
    // The user keeps their box; the newer file changed it too: a follow-up, theirs against the version they chose.
    await user.click(within(within(dialog).getByRole('group', { name: 'Overlap 1, your version' })).getByRole('checkbox'));
    await user.click(within(dialog).getByRole('button', { name: 'Save result' }));
    const followUp = await screen.findByRole('dialog', { name: 'This diagram changed on disk again' });
    expect(within(followUp).getByText('The version you chose')).toBeTruthy();
    expect(within(followUp).getByText('Changed again meanwhile')).toBeTruthy();
    expect(await diskXml(s)).toBe(await canonical(edited('Theirs again')));
    await user.click(within(within(followUp).getByRole('group', { name: 'Overlap 1, version on disk' })).getByRole('checkbox'));
    await user.click(within(followUp).getByRole('button', { name: 'Save result' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /changed on disk/ })).toBeNull());
    await waitFor(async () => expect(await canonical(client().xml)).toBe(await canonical(edited('Theirs again'))));
  });

  it('closed while another program’s change is read: the user’s version is kept with "Open again", which combines both (D-38)', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const theirs = await svgWith(s, renamedDb('Postgres'));
    await openOverview(s);
    const real = s.diagrams.open.bind(s.diagrams);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const open = vi.spyOn(s.diagrams, 'open').mockImplementation(async (path) => {
      await held;
      return real(path);
    });
    act(() => client().change(edited('Mine')));
    await sleep(10);
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    await waitFor(() => expect(open).toHaveBeenCalled());
    act(() => {
      location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
    });
    await waitFor(() => expect(screen.queryByTestId('diagram-editor')).toBeNull());
    release();
    // Not written over the other program's change, and not lost: a notification with "Open again".
    await waitFor(() => expect(structureToasts.visibleToasts.map((t) => t.content.title)).toEqual(['overview.drawio.svg is not saved.']));
    expect(await diskXml(s)).toBe(await canonical(renamedDb('Postgres')));
    open.mockRestore();
    act(() => structureToasts.visibleToasts[0]!.content.action!.onAction());
    await editor();
    const both = await canonical(edited('Mine').replace('value="Database"', 'value="Postgres"'));
    await waitFor(async () => expect(await canonical(client().xml)).toBe(both));
    await waitFor(async () => expect(await diskXml(s)).toBe(both));
    expect(screen.queryByRole('dialog', { name: /changed on disk/ })).toBeNull();
  });

  it('a version on disk that is not a readable diagram is not taken: the change not written yet stays and the header says "Not saved."', async () => {
    // Regression: the reload dropped the pending change first and then ignored the read error, so the header kept
    // "Saved to working tree" while every later write failed without a word.
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    act(() => client().change(edited('Mine')));
    await sleep(10);
    act(() => client().command('save'));
    await within(e).findByText('Saved to working tree');
    act(() => client().change(edited('Mine 2')));
    await sleep(10);
    // An SVG optimizer drops the diagram data.
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')));
    const failed = await within(e).findByTestId('diagram-write-error');
    expect(failed.textContent).toContain('Not saved.');
    expect(failed.textContent).toContain('is not a readable diagram any more');
    expect(within(e).queryByText('Saved to working tree')).toBeNull();
    expect(client().merges).toHaveLength(0);
    expect(client().loads).toHaveLength(1);
    // The change is still there to write: writing it finds the unreadable file, and the header keeps saying so.
    act(() => client().command('save'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await sleep(30);
    expect(within(e).getByTestId('diagram-write-error').textContent).toContain('is not a readable diagram any more');
    expect(await canonical(client().xml)).toBe(await canonical(edited('Mine 2')));
    // Closing the window: the caller learns that the diagram is not written.
    await act(async () => {
      await expect(s.diagrams.flushWrites()).rejects.toMatchObject({ code: 'PARSE_ERROR' });
    });
  });

  it('a change on disk that is gone again when the editor reads the file leaves the change not written yet alone', async () => {
    // Regression: the reload dropped the pending change before it read the file, also when it found the editor's blob.
    diagramWriteTiming.idleMs = 400;
    const s = services();
    const theirs = await svgWith(s, edited('Theirs'));
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    act(() => client().change(edited('Mine')));
    await sleep(10);
    // Another program writes the file and puts it back right away (the editor reads it after both).
    await act(() =>
      Promise.all([s.mock.writeDiagramExternally(OVERVIEW, theirs), s.mock.writeDiagramExternally(OVERVIEW, new TextEncoder().encode(SAMPLE_DIAGRAM_SVG))]),
    );
    await within(e).findByText('Saved to working tree');
    expect(save).toHaveBeenCalledTimes(1);
    expect(client().merges).toHaveLength(0);
    expect(await diskXml(s)).toBe(await canonical(edited('Mine')));
  });

  it('a write that finds a newer version which is gone again when re-read says "Not saved."; Try again writes it', async () => {
    // Regression: the reload found the editor's own blob and returned, so the change was neither written nor reported.
    const user = userEvent.setup();
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save').mockRejectedValueOnce(new GitEditError('CONFLICT', `"${OVERVIEW}" changed on disk since it was opened.`));
    const e = await openOverview(s);
    act(() => client().change(edited('Mine')));
    const failed = await within(e).findByTestId('diagram-write-error');
    expect(failed.textContent).toContain('Not saved.');
    expect(client().merges).toHaveLength(0);
    await user.click(within(failed).getByRole('button', { name: 'Try again' }));
    await within(e).findByText('Saved to working tree');
    expect(save).toHaveBeenCalledTimes(2);
    expect(await diskXml(s)).toBe(await canonical(edited('Mine')));
  });

  it('a plain .drawio file left with conflict markers is not taken either', async () => {
    const path = 'docs/guides/flow.drawio';
    const s = services();
    mount(s);
    act(() => createDiagramFile(path, 'drawio'));
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    act(() => client().change(SAMPLE_XML));
    await within(e).findByRole('heading', { name: 'flow.drawio' });
    await within(e).findByText('Saved to working tree');
    const conflicted = `<<<<<<< HEAD\n${edited('Ours')}\n=======\n${edited('Theirs')}\n>>>>>>> stash\n`;
    await act(() => s.mock.writeDiagramExternally(path, new TextEncoder().encode(conflicted)));
    const failed = await within(e).findByTestId('diagram-write-error');
    expect(failed.textContent).toContain('is not a readable diagram any more');
    expect(client().merges).toHaveLength(0);
  });

  it('the file put back to a version the editor wrote earlier (an agent’s edit undone) is loaded too', async () => {
    // Regression: every blob the editor ever wrote counted as its own, so the restore was ignored and the next run of
    // edits was thrown away by the CONFLICT that followed.
    const s = services();
    const theirs = await svgWith(s, edited('Theirs'));
    const e = await openOverview(s);
    act(() => client().change(edited('Mine')));
    await within(e).findByText('Saved to working tree');
    const mine = dataUrlBytes(s.pages.assetUrl(OVERVIEW));
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, theirs));
    await within(e).findByText('Reloaded: changed outside GitEdit.md');
    await waitFor(async () => expect(await canonical(client().xml)).toBe(await canonical(edited('Theirs'))));
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, mine));
    await waitFor(() => expect(client().merges).toHaveLength(2));
    await waitFor(async () => expect(await canonical(client().xml)).toBe(await canonical(edited('Mine'))));
    // The next edit is written over the version put back.
    const save = vi.spyOn(s.diagrams, 'save');
    act(() => client().change(edited('Mine 2')));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].expectOid).toBe(await gitBlobOid(mine));
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Mine 2'))));
  });

  it('deleted on disk: writing stops, the header says so, and Put it back writes the diagram as shown', async () => {
    const user = userEvent.setup();
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, null));
    const note = await within(e).findByTestId('diagram-deleted');
    expect(note.textContent).toContain('Deleted outside GitEdit.md');
    act(() => client().change(edited('Mine')));
    await sleep(IDLE_MS * 4);
    expect(save).not.toHaveBeenCalled();
    await expect(s.diagrams.open(OVERVIEW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await user.click(within(note).getByRole('button', { name: 'Put it back' }));
    await waitFor(() => expect(within(e).queryByTestId('diagram-deleted')).toBeNull());
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toMatchObject({ path: OVERVIEW, expectOid: null });
    expect(await diskXml(s)).toBe(await canonical(edited('Mine')));
    await within(e).findByText('Saved to working tree');
  });

  it('own writes are no change on disk', async () => {
    const s = services();
    const e = await openOverview(s);
    act(() => client().change(edited('Mine')));
    await within(e).findByText('Saved to working tree');
    // The watcher reports the file we just wrote (an echo): nothing happens.
    const bytes = dataUrlBytes(s.pages.assetUrl(OVERVIEW));
    await act(() => s.mock.writeDiagramExternally(OVERVIEW, bytes));
    await sleep(30);
    expect(within(e).queryByTestId('diagram-disk-note')).toBeNull();
    expect(client().merges).toHaveLength(0);
  });
});

describe('AI edits in the open diagram (FR-AI-27, FR-AI-41, D-36)', () => {
  it('are written like the user’s; the header says who changed it until the user’s next edit', async () => {
    const s = services({ ai: true });
    const attach = vi.spyOn(s.ai, 'attachDiagramEditor');
    const e = await openOverview(s);
    await waitFor(() => expect(attach).toHaveBeenCalled());
    const handle = attach.mock.calls.at(-1)![0];
    expect(Object.keys(await handle.read()).sort()).toEqual(['currentPage', 'pages', 'selection']);
    await act(() => handle.patch({ pageId: 'overview', base: SAMPLE_XML, xml: edited('Cache'), by: 'Claude Code' }));
    await waitFor(() => expect(within(e).getByTestId('diagram-ai-note').textContent).toBe('Changed by Claude Code'));
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Cache'))));
    expect(within(e).getByTestId('diagram-ai-note').textContent).toBe('Changed by Claude Code');
    act(() => client().change(edited('Gateway')));
    await waitFor(() => expect(within(e).queryByTestId('diagram-ai-note')).toBeNull());
    await waitFor(async () => expect(await diskXml(s)).toBe(await canonical(edited('Gateway'))));
  });
});

describe('AI preparation in the open diagram (FR-AI-26, D-43)', () => {
  it('runs in the open editor’s draw.io with the changed cells, leaving edge parents and containers to patch, given the time a load of the page may take', async () => {
    const s = services({ ai: true });
    const attach = vi.spyOn(s.ai, 'attachDiagramEditor');
    await openOverview(s);
    await waitFor(() => expect(attach).toHaveBeenCalled());
    const handle = attach.mock.calls.at(-1)![0];
    const xml = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${'<mxCell id="n" vertex="1" parent="1"/>'.repeat(400)}</root></mxGraphModel>`;
    expect(await handle.prepare(xml, ['a', 'e1'])).toBe(xml);
    expect(await handle.prepare(xml, null)).toBe(xml);
    expect(client().aiCalls.filter(([op]) => op === 'prepare')).toEqual([
      ['prepare', { xml, cells: ['a', 'e1'], live: true }, drawioRequestTimeoutMs(xml.length)],
      ['prepare', { xml, cells: null, live: true }, drawioRequestTimeoutMs(xml.length)],
    ]);
    expect(drawioRequestTimeoutMs(xml.length)).toBe(12_000);
  });
});

describe('drafts kept by earlier versions in "Recover unsaved changes" (NFR-05, D-28, D-36)', () => {
  it('lists the diagram draft and compares the disk image with the rendered draft side by side', async () => {
    const s = services({ seed: true });
    mount(s);
    const d = await screen.findByTestId('recovery-dialog', {}, { timeout: 5000 });
    const option = await within(d).findByRole('option', { name: /overview\.drawio\.svg/ });
    expect(option.textContent).toContain('architecture/diagrams/overview.drawio.svg');
    const disk = await within(d).findByTestId('recovery-disk-image');
    const draft = await within(d).findByTestId('recovery-draft-image');
    // Left: the file's own image (export page); right: the draft's first page from the render instance (4 boxes + edges).
    expect(disk.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(atob(draft.getAttribute('src')!.split(',')[1]!)).toContain('data-cells="8"');
    expect(within(d).getByRole('region', { name: 'On disk' })).toBeTruthy();
    expect(within(d).getByRole('region', { name: 'Your draft' })).toBeTruthy();
    const notice = within(d).getByTestId('recovery-notice');
    expect(notice.dataset['disk']).toBe('unchanged');
    expect(notice.textContent).toContain('export page');
    expect(notice.textContent).toContain('Restoring writes the draft into the file');
    expect(s.diagrams.drafts.get().map((x) => x.id)).toEqual([OVERVIEW]);
  });

  it('Discard asks first, then drops the draft and leaves the file', async () => {
    const user = userEvent.setup();
    const s = services({ seed: true });
    const before = s.pages.assetUrl(OVERVIEW);
    mount(s);
    const d = await screen.findByTestId('recovery-dialog', {}, { timeout: 5000 });
    await within(d).findByTestId('recovery-draft-image');
    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm.textContent).toContain('Discard the unsaved changes to “overview.drawio.svg”?');
    await user.click(within(confirm).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByTestId('recovery-dialog')).toBeNull());
    expect(await s.diagrams.draft(OVERVIEW)).toBeNull();
    expect(s.pages.assetUrl(OVERVIEW)).toBe(before);
  });

  it('Restore opens the editor with the draft, which writes it into the file at once and drops the draft', async () => {
    const user = userEvent.setup();
    const s = services({ seed: true });
    mount(s);
    const d = await screen.findByTestId('recovery-dialog', {}, { timeout: 5000 });
    await within(d).findByTestId('recovery-draft-image');
    await user.click(within(d).getByRole('button', { name: 'Restore' }));
    const e = await editor();
    expect(loc()).toMatchObject({ overlay: 'diagram', overlayParams: { path: OVERVIEW } });
    await waitFor(() => expect(client().loads).toEqual([SAMPLE_DRAFT_XML]));
    await within(e).findByText('Saved to working tree');
    expect(await diskXml(s)).toBe(await canonical(SAMPLE_DRAFT_XML));
    await waitFor(async () => expect(await s.diagrams.draft(OVERVIEW)).toBeNull());
    expect(s.diagrams.drafts.get()).toEqual([]);
  });

  it('a draft of a new slash-menu diagram: Restore opens its page in Edit, the write creates the file and queues its Markdown', async () => {
    const user = userEvent.setup();
    const id = `${DEPLOY}#new-diagram-t1`;
    const s = services({
      drafts: [
        { id, target: { kind: 'new', page: DEPLOY, token: 't1' }, format: 'drawio.svg', baseOid: null, savedAt: '2026-09-28T09:30:00Z', xml: SAMPLE_XML },
      ],
    });
    mount(s);
    const d = await screen.findByTestId('recovery-dialog', {}, { timeout: 5000 });
    const option = await within(d).findByRole('option', { name: /New diagram/ });
    expect(option.textContent).toContain('On guides/deploy.md');
    expect(await within(d).findByText('New diagram: there is no file yet.')).toBeTruthy();
    expect(within(d).getByTestId('recovery-notice').dataset['disk']).toBe('new');
    await within(d).findByTestId('recovery-draft-image');
    await user.click(within(d).getByRole('button', { name: 'Restore' }));
    const e = await editor();
    await within(e).findByRole('heading', { name: 'diagram.drawio.svg' });
    expect(loc()).toMatchObject({ route: { screen: 'page', path: DEPLOY, mode: 'edit' }, overlay: 'diagram' });
    // The page editor (not mounted here) inserts it at its caret when it opens.
    expect(useDiagramStore.getState().inserts).toEqual([{ page: DEPLOY, markdown: '![](deploy.assets/diagram.drawio.svg)' }]);
    await waitFor(async () => expect(await s.diagrams.listDrafts()).toEqual([]));
  });

  it('a draft of a tree "New diagram": Restore creates the file with it', async () => {
    const user = userEvent.setup();
    const path = 'docs/guides/flow.drawio.svg';
    const s = services({
      drafts: [{ id: path, target: { kind: 'new-file', path }, format: 'drawio.svg', baseOid: null, savedAt: '2026-09-28T09:30:00Z', xml: SAMPLE_XML }],
    });
    mount(s);
    const d = await screen.findByTestId('recovery-dialog', {}, { timeout: 5000 });
    await within(d).findByTestId('recovery-draft-image');
    await user.click(within(d).getByRole('button', { name: 'Restore' }));
    const e = await editor();
    await within(e).findByRole('heading', { name: 'flow.drawio.svg' });
    expect(loc()).toMatchObject({ route: { screen: 'diagram', path }, overlayParams: { path } });
    expect(await diskXml(s, path)).toBe(await canonical(SAMPLE_XML));
    await waitFor(async () => expect(await s.diagrams.listDrafts()).toEqual([]));
  });

  it('opening the editor on a diagram with a kept draft opens the file as it is, without asking first', async () => {
    const s = services({ seed: true });
    const save = vi.spyOn(s.diagrams, 'save');
    mount(s, `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read&overlay=diagram&o.path=${encodeURIComponent(OVERVIEW)}`);
    await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    expect(await canonical(client().loads[0]!)).toBe(await canonical(SAMPLE_XML));
    expect(loc().overlay).toBe('diagram');
    await sleep(IDLE_MS * 3);
    expect(save).not.toHaveBeenCalled();
    expect(await s.diagrams.draft(OVERVIEW)).not.toBeNull();
  });
});

describe('renaming the open diagram (FR-DIO-01, FR-TREE-06)', () => {
  const RENAMED = 'docs/architecture/diagrams/system.drawio.svg';
  const ARCHITECTURE = 'docs/architecture/README.md';

  /** Opens "Rename…" in the editor's header and submits `stem` as the new name. */
  async function rename(e: HTMLElement, stem: string) {
    const user = userEvent.setup();
    await user.click(within(e).getByRole('button', { name: 'Rename file' }));
    const dialog = await screen.findByTestId('diagram-rename-dialog');
    const field = within(dialog).getByRole('textbox', { name: 'File name' });
    expect(field).toHaveProperty('value', 'overview');
    await user.clear(field);
    await user.type(field, stem);
    await user.click(within(dialog).getByRole('button', { name: 'Rename' }));
    return user;
  }

  it('writes what is pending, renames the file with its links, and keeps editing the renamed file', async () => {
    diagramWriteTiming.idleMs = 60_000;
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    act(() => client().change(edited('Gateway')));
    const user = await rename(e, 'system');
    // The page links to it: the dialog lists what changes first, as the structural preview does.
    const preview = await screen.findByTestId('diagram-rename-preview');
    expect(within(preview).getByText('architecture/README.md')).toBeTruthy();
    await user.click(within(preview).getByRole('button', { name: 'Rename' }));
    await within(e).findByRole('heading', { name: 'system.drawio.svg' });
    expect(loc().overlayParams).toEqual({ path: RENAMED });
    // The same editor goes on (no second load), and its own move is no deletion on disk.
    expect(fake.clients).toHaveLength(1);
    expect(client().loads).toHaveLength(1);
    expect(within(e).queryByTestId('diagram-deleted')).toBeNull();
    // The change made before was written first, so the renamed file holds it; the old name is gone; the link follows.
    expect(save.mock.calls.map((c) => c[0].path)).toEqual([OVERVIEW]);
    expect(await diskXml(s, RENAMED)).toBe(await canonical(edited('Gateway')));
    await expect(s.diagrams.open(OVERVIEW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await s.pages.markdown(ARCHITECTURE)).toContain('![Overview](diagrams/system.drawio.svg)');
    // Later changes are written to the new name, against the blob the move kept.
    const written = await save.mock.results[0]!.value;
    act(() => client().change(edited('Cache')));
    act(() => client().command('save'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ path: RENAMED, expectOid: written.oid });
    await waitFor(async () => expect(await diskXml(s, RENAMED)).toBe(await canonical(edited('Cache'))));
    await expect(s.diagrams.open(OVERVIEW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('Undo of the rename moves the file back, and the open editor follows it instead of calling it deleted', async () => {
    const s = services();
    const save = vi.spyOn(s.diagrams, 'save');
    const e = await openOverview(s);
    const user = await rename(e, 'system');
    await user.click(within(await screen.findByTestId('diagram-rename-preview')).getByRole('button', { name: 'Rename' }));
    await within(e).findByRole('heading', { name: 'system.drawio.svg' });
    await act(() => undoApplied(s, s.workspace.lastApplied.get()!.id));
    await within(e).findByRole('heading', { name: 'overview.drawio.svg' });
    expect(loc().overlayParams).toEqual({ path: OVERVIEW });
    expect(within(e).queryByTestId('diagram-deleted')).toBeNull();
    expect(await s.pages.markdown(ARCHITECTURE)).toContain('![Overview](diagrams/overview.drawio.svg)');
    act(() => client().change(edited('Gateway')));
    await within(e).findByText('Saved to working tree');
    expect(save.mock.calls.map((c) => c[0].path)).toEqual([OVERVIEW]);
    expect(await diskXml(s)).toBe(await canonical(edited('Gateway')));
    await expect(s.diagrams.open(RENAMED)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('an editor the URL opened stays open on the renamed file, and the diagram screen behind it follows', async () => {
    const s = services();
    mount(s, `#/diagram?path=${encodeURIComponent(OVERVIEW)}&overlay=diagram&o.path=${encodeURIComponent(OVERVIEW)}`);
    const e = await editor();
    await waitFor(() => expect(client().loads).toHaveLength(1));
    await waitFor(() => expect(e.querySelector('.ge-diagram__frame.is-hidden')).toBeNull());
    const user = await rename(e, 'system');
    await user.click(within(await screen.findByTestId('diagram-rename-preview')).getByRole('button', { name: 'Rename' }));
    await within(e).findByRole('heading', { name: 'system.drawio.svg' });
    expect(loc()).toMatchObject({ route: { screen: 'diagram', path: RENAMED }, overlay: 'diagram', overlayParams: { path: RENAMED } });
    expect(fake.clients).toHaveLength(1);
    expect(client().loads).toHaveLength(1);
    expect(screen.getByTestId('diagram-editor')).toBe(e);
  });

  it('keeps the format: another diagram ending is refused, Cancel and Escape leave the file and the editor as they were', async () => {
    const s = services();
    const plan = vi.spyOn(s.workspace, 'plan');
    const e = await openOverview(s);
    const user = userEvent.setup();
    await user.click(within(e).getByRole('button', { name: 'Rename file' }));
    let dialog = await screen.findByTestId('diagram-rename-dialog');
    const field = within(dialog).getByRole('textbox', { name: 'File name' });
    await user.clear(field);
    await user.type(field, 'system.drawio.png');
    expect(within(dialog).getByText('A .drawio.svg diagram keeps its ending.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Rename' })).toHaveProperty('disabled', true);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('diagram-rename-dialog')).toBeNull());
    await user.click(within(e).getByRole('button', { name: 'Rename file' }));
    dialog = await screen.findByTestId('diagram-rename-dialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('diagram-rename-dialog')).toBeNull());
    expect(loc()).toMatchObject({ overlay: 'diagram', overlayParams: { path: OVERVIEW } });
    expect(screen.getByTestId('diagram-editor')).toBe(e);
    expect(plan).not.toHaveBeenCalled();
  });
});

describe('restored slash-menu diagrams reach their page (D-28)', () => {
  it("the page's editor inserts the queued Markdown at its caret", async () => {
    const s = services();
    useDiagramStore.setState({ inserts: [{ page: DEPLOY, markdown: '![](deploy.assets/diagram.drawio.svg)' }] });
    location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`;
    render(
      <ServicesProvider services={s}>
        <CommandLayer />
        <Pages />
      </ServicesProvider>,
    );
    await waitFor(() => expect(activePageEditor()?.document.text).toContain('![](deploy.assets/diagram.drawio.svg)'));
    expect(useDiagramStore.getState().inserts).toEqual([]);
  });
});

/** `xml` with a second, empty page "Deployment" (id `deploy`), for the image page menu (F22). */
function twoPages(xml: string): string {
  return xml.replace(
    '</mxfile>',
    '  <diagram id="deploy" name="Deployment">\n    <mxGraphModel>\n      <root>\n        <mxCell id="0" />\n      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>',
  );
}
