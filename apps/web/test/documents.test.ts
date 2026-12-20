// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true}}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebDocuments } from '../src/documents';

/**
 * Print and export in the browser (`src/documents.ts`, FR-MD-13, F57, #188): Export as HTML downloads the document once
 * per chosen target, Print loads it into a frame that can run nothing and waits for the print dialog to close.
 */

const DOC = { html: '<!doctype html><title>Deploy guide</title><p>Hello</p>', title: 'Deploy guide', remoteImages: false };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('Export as HTML in the browser (#188)', () => {
  let clicked: HTMLAnchorElement[];
  /** Whether each link was in the page while the browser started the download. */
  let connected: boolean[];
  let blobs: Blob[];
  let revoked: string[];
  beforeEach(() => {
    clicked = [];
    connected = [];
    blobs = [];
    revoked = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
      connected.push(this.isConnected);
    });
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => (blobs.push(b as Blob), `blob:app/${blobs.length}`));
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => void revoked.push(u));
  });

  it('downloads the document under the suggested name and lets the URL go a minute later', async () => {
    vi.useFakeTimers();
    const docs = createWebDocuments();
    expect(docs.pdf).toBe('print');
    const target = await docs.chooseExportFile({ format: 'html', suggestedName: 'Deploy guide.html' });
    expect(target).toMatchObject({ name: 'Deploy guide.html', format: 'html' });
    await docs.writeExportFile(target!, DOC);
    expect(clicked.map((a) => ({ href: a.href, download: a.download, rel: a.rel }))).toEqual([
      { href: 'blob:app/1', download: 'Deploy guide.html', rel: 'noopener' },
    ]);
    expect(connected).toEqual([true]);
    expect(blobs[0]?.type).toBe('text/html;charset=utf-8');
    expect(await blobs[0]?.text()).toBe(DOC.html);
    expect(document.querySelector('a')).toBeNull();
    vi.advanceTimersByTime(59_999);
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(revoked).toEqual(['blob:app/1']);
  });

  it('writes a target once; an unknown one asks to choose again', async () => {
    const docs = createWebDocuments();
    const target = (await docs.chooseExportFile({ format: 'html', suggestedName: 'a.html' }))!;
    await docs.writeExportFile(target, DOC);
    await expect(docs.writeExportFile(target, DOC)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(docs.writeExportFile({ id: 'export-99', name: 'x.html', format: 'html' }, DOC)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // A target of another instance (another tab's) is not this one's, even with the same id.
    await expect(createWebDocuments().writeExportFile(target, DOC)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(clicked).toHaveLength(1);
  });

  it('a cancelled export downloads nothing and drops the target', async () => {
    const docs = createWebDocuments();
    const target = (await docs.chooseExportFile({ format: 'html', suggestedName: 'a.html' }))!;
    await expect(docs.writeExportFile(target, DOC, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(docs.writeExportFile(target, DOC)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(clicked).toEqual([]);
  });

  it('does not write a PDF itself: the browser saves PDFs from its print dialog', async () => {
    const docs = createWebDocuments();
    const target = (await docs.chooseExportFile({ format: 'pdf', suggestedName: 'a.pdf' }))!;
    await expect(docs.writeExportFile(target, DOC)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(clicked).toEqual([]);
    expect(blobs).toEqual([]);
  });
});

describe('Print in the browser (#188)', () => {
  /** The frame the printer appends, with a fake window whose `print()` the test controls. */
  function watchFrames(print: () => void = () => {}) {
    const frames: HTMLIFrameElement[] = [];
    const win = Object.assign(new EventTarget(), { focus: vi.fn(), print: vi.fn(print) });
    const append = document.body.append.bind(document.body);
    vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
      for (const n of nodes) {
        if (n instanceof HTMLIFrameElement) {
          frames.push(n);
          Object.defineProperty(n, 'contentWindow', { configurable: true, value: win });
          Object.defineProperty(n, 'contentDocument', { configurable: true, value: { fonts: { ready: Promise.resolve() } } });
        }
      }
      append(...nodes);
    });
    return { frames, win };
  }

  /** Waits until the printer appended its frame, then lets it load. */
  async function loaded(frames: HTMLIFrameElement[]): Promise<HTMLIFrameElement> {
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    frames[0]!.dispatchEvent(new Event('load'));
    return frames[0]!;
  }

  it('prints from a frame that can run no script, and waits until the dialog closed', async () => {
    const { frames, win } = watchFrames();
    let done = false;
    const printing = createWebDocuments()
      .print(DOC)
      .then(() => (done = true));
    const frame = await loaded(frames);
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin allow-modals');
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    expect(frame.title).toBe('Deploy guide');
    expect(frame.srcdoc).toBe(DOC.html);
    await vi.waitFor(() => expect(win.print).toHaveBeenCalledOnce());
    expect(win.focus).toHaveBeenCalled();
    expect(done).toBe(false);
    win.dispatchEvent(new Event('afterprint'));
    await printing;
    expect(frame.isConnected).toBe(false);
  });

  it("ends the wait on the page's afterprint or the user's next key, where the frame sends none", async () => {
    for (const end of [
      () => window.dispatchEvent(new Event('afterprint')),
      () => document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true })),
    ]) {
      const { frames, win } = watchFrames();
      const printing = createWebDocuments().print(DOC);
      await loaded(frames);
      await vi.waitFor(() => expect(win.print).toHaveBeenCalled());
      end();
      await printing;
      expect(document.querySelector('iframe')).toBeNull();
      vi.restoreAllMocks();
    }
  });

  it('resolves at once when the browser refuses the dialog', async () => {
    const { frames } = watchFrames(() => {
      throw new Error('printing is disabled');
    });
    const printing = createWebDocuments().print(DOC);
    await loaded(frames);
    await printing;
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('Cancel before, while loading or while the dialog is open ends it and removes the frame', async () => {
    const { frames, win } = watchFrames();
    await expect(createWebDocuments().print(DOC, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(frames).toEqual([]);

    const whileLoading = new AbortController();
    const loading = createWebDocuments().print(DOC, { signal: whileLoading.signal });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    whileLoading.abort();
    await expect(loading).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(frames[0]!.isConnected).toBe(false);
    expect(win.print).not.toHaveBeenCalled();

    frames.length = 0;
    const whileOpen = new AbortController();
    const open = createWebDocuments().print(DOC, { signal: whileOpen.signal });
    await loaded(frames);
    await vi.waitFor(() => expect(win.print).toHaveBeenCalledOnce());
    whileOpen.abort();
    await open;
    expect(frames[0]!.isConnected).toBe(false);
  });

  it('says so when the browser gives the frame no window to print', async () => {
    const frames: HTMLIFrameElement[] = [];
    const append = document.body.append.bind(document.body);
    vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
      for (const n of nodes) if (n instanceof HTMLIFrameElement) frames.push(Object.defineProperty(n, 'contentWindow', { configurable: true, value: null }));
      append(...nodes);
    });
    const printing = createWebDocuments().print(DOC);
    await loaded(frames);
    await expect(printing).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(frames[0]!.isConnected).toBe(false);
  });
});
