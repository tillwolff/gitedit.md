import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createWindowDocuments, exportRequestAllowed, LOAD_TIMEOUT_MS, renderPdf, safeExportName, withExtension } from '../src/main/documents';

const dialogs: { defaultPath?: string; filters?: unknown }[] = [];
let answer: { canceled: boolean; filePath?: string } = { canceled: true };

/** The export window and its session as fakes: each test says how loading, printing and renaming go. */
const fake = vi.hoisted(() => {
  type Request = { url: string; webContentsId?: number; resourceType?: string };
  class FakeWindow {
    static nextId = 1;
    readonly options: unknown;
    url = '';
    destroyed = false;
    stopped = false;
    readonly listeners = new Map<string, (...a: unknown[]) => void>();
    readonly webContents;
    constructor(options: unknown) {
      this.options = options;
      this.webContents = {
        id: FakeWindow.nextId++,
        openHandler: undefined as (() => unknown) | undefined,
        setWindowOpenHandler(h: () => unknown) {
          this.openHandler = h;
        },
        on: (event: string, cb: (...a: unknown[]) => void) => void this.listeners.set(event, cb),
        stop: () => {
          this.stopped = true;
          this.abortLoad?.(Object.assign(new Error('ERR_ABORTED (-3) loading'), { code: 'ERR_ABORTED' }));
        },
        printToPDF: (o: unknown) => knobs.pdf(this, o),
        print: (o: unknown, cb: (ok: boolean, reason: string) => void) => knobs.print(this, o, cb),
      };
      knobs.windows.push(this);
    }
    abortLoad: ((e: Error) => void) | undefined;
    on(event: string, cb: (...a: unknown[]) => void) {
      this.listeners.set(event, cb);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.abortLoad?.(new Error('Object has been destroyed'));
      this.listeners.get('closed')?.();
    }
    loadURL(url: string) {
      this.url = url;
      return knobs.load(this);
    }
  }
  const session = {
    partitions: [] as { name: string; options: unknown }[],
    permissionRequest: undefined as ((wc: unknown, p: string, cb: (ok: boolean) => void) => void) | undefined,
    permissionCheck: undefined as (() => boolean) | undefined,
    beforeRequest: undefined as ((d: Request, cb: (r: { cancel: boolean }) => void) => void) | undefined,
  };
  const knobs = {
    FakeWindow,
    session,
    windows: [] as FakeWindow[],
    country: 'DE' as string | (() => string),
    documents: '/home/user/Documents' as string | null,
    /** Default: the page loads at once. */
    load: (_w: FakeWindow): Promise<void> => Promise.resolve(),
    pdf: (_w: FakeWindow, _o: unknown): Promise<Buffer> => Promise.resolve(Buffer.from('%PDF-1.7 fake')),
    print: (_w: FakeWindow, _o: unknown, cb: (ok: boolean, reason: string) => void): void => cb(true, ''),
    /** A failure the rename into place meets (`EBUSY`, …), or none. */
    renameError: null as NodeJS.ErrnoException | null,
    /** Whether the export window's session lets the request through. */
    allows(r: Request): boolean {
      let cancel = true;
      session.beforeRequest!(r, (x) => (cancel = x.cancel));
      return !cancel;
    },
  };
  return knobs;
});

// `documents.ts` runs in Electron's main process: the Save dialog answers what a test sets; the export window, its
// session and the rename into place are the fakes above.
vi.mock('electron', () => ({
  app: {
    getPath: () => {
      if (fake.documents === null) throw new Error('no documents folder');
      return fake.documents;
    },
    getLocaleCountryCode: () => (typeof fake.country === 'string' ? fake.country : fake.country()),
  },
  dialog: {
    showSaveDialog: async (_win: unknown, o: { defaultPath?: string; filters?: unknown }) => {
      dialogs.push(o);
      return answer;
    },
  },
  session: {
    fromPartition: (name: string, options: unknown) => {
      fake.session.partitions.push({ name, options });
      return {
        setPermissionRequestHandler: (h: typeof fake.session.permissionRequest) => void (fake.session.permissionRequest = h),
        setPermissionCheckHandler: (h: typeof fake.session.permissionCheck) => void (fake.session.permissionCheck = h),
        webRequest: { onBeforeRequest: (h: typeof fake.session.beforeRequest) => void (fake.session.beforeRequest = h) },
      };
    },
  },
  BrowserWindow: fake.FakeWindow,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return { ...real, rename: (from: string, to: string) => (fake.renameError ? Promise.reject(fake.renameError) : real.rename(from, to)) };
});

const DOC = { html: '<!DOCTYPE html>\n<html><body><p>Hello</p></body></html>', title: 'Hello', remoteImages: false };

describe('print and export in main (FR-MD-13, MainApi v11)', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gitedit-export-test-'));
    dialogs.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('suggests a safe file name with the format’s extension, never a path', () => {
    expect(safeExportName('Deploy guide', 'pdf')).toBe('Deploy guide.pdf');
    expect(safeExportName('Deploy guide.pdf', 'pdf')).toBe('Deploy guide.pdf');
    expect(safeExportName('../../etc/passwd', 'html')).toBe('passwd.html');
    expect(safeExportName(String.raw`C:\Windows\win.ini`, 'html')).toBe('win.ini.html');
    expect(safeExportName('a:b*c?', 'pdf')).toBe('a b c.pdf');
    // A drive-like prefix is part of the name on every system (Windows' `path.basename` would drop it).
    expect(safeExportName('C:report', 'pdf')).toBe('C report.pdf');
    expect(safeExportName('CON', 'pdf')).toBe('Export CON.pdf');
    expect(safeExportName('', 'html')).toBe('Export.html');
    expect(safeExportName(42 as unknown as string, 'pdf')).toBe('Export.pdf');
  });

  it('adds the extension to a name typed without it', () => {
    expect(withExtension('/x/report', 'pdf')).toBe('/x/report.pdf');
    expect(withExtension('/x/report.PDF', 'pdf')).toBe('/x/report.PDF');
    expect(withExtension('/x/page.htm', 'html')).toBe('/x/page.htm');
    expect(withExtension('/x/page.pdf', 'html')).toBe('/x/page.pdf.html');
  });

  it('lets the export window load files in its own folder and data: only, https pictures only when allowed', () => {
    const folder = join(tmpdir(), 'gitedit-export-1');
    const o = { folder, remoteImages: false };
    expect(exportRequestAllowed(pathToFileURL(join(folder, 'document.html')).href, o)).toBe(true);
    expect(exportRequestAllowed('data:image/png;base64,AA', o)).toBe(true);
    expect(exportRequestAllowed(pathToFileURL(join(tmpdir(), 'gitedit-export-2', 'document.html')).href, o)).toBe(false);
    expect(exportRequestAllowed(pathToFileURL(join(folder, '..', 'secret.txt')).href, o)).toBe(false);
    expect(exportRequestAllowed('file:///etc/passwd', o)).toBe(false);
    expect(exportRequestAllowed('https://cdn.example/a.png', { ...o, resourceType: 'image' })).toBe(false);
    expect(exportRequestAllowed('https://cdn.example/a.png', { ...o, remoteImages: true, resourceType: 'image' })).toBe(true);
    // Never plain http, and even then only pictures: no stylesheet, font or page from elsewhere.
    expect(exportRequestAllowed('http://cdn.example/a.png', { ...o, remoteImages: true, resourceType: 'image' })).toBe(false);
    expect(exportRequestAllowed('https://cdn.example/a.css', { ...o, remoteImages: true, resourceType: 'stylesheet' })).toBe(false);
    expect(exportRequestAllowed('gitedit-asset://repo/worktree/a.png', { ...o, remoteImages: true, resourceType: 'image' })).toBe(false);
  });

  it('writes the HTML to the file chosen in the Save dialog, once, and never to a path the renderer names', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    answer = { canceled: false, filePath: join(dir, 'Deploy guide') };
    const target = await docs.chooseExportFile({ format: 'html', suggestedName: 'Deploy guide' });
    expect(dialogs[0]?.defaultPath).toBe(join('/home/user/Documents', 'Deploy guide.html'));
    expect(target).toMatchObject({ name: 'Deploy guide.html', format: 'html' });
    expect(Object.keys(target!)).toEqual(['id', 'name', 'format']);
    await docs.writeExportFile(target!.id, DOC);
    expect(await readFile(join(dir, 'Deploy guide.html'), 'utf8')).toBe(DOC.html);
    // Written next to it and renamed into place: no part file is left.
    expect(await readdir(dir)).toEqual(['Deploy guide.html']);
    // An id works once; an unknown one never.
    await expect(docs.writeExportFile(target!.id, DOC)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(docs.writeExportFile(join(dir, 'x.html'), DOC)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns null for a cancelled dialog and refuses unknown formats and documents that are not text', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    answer = { canceled: true };
    expect(await docs.chooseExportFile({ format: 'pdf', suggestedName: 'x' })).toBeNull();
    await expect(docs.chooseExportFile({ format: 'exe' as 'pdf', suggestedName: 'x' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    answer = { canceled: false, filePath: join(dir, 'a.html') };
    const target = await docs.chooseExportFile({ format: 'html', suggestedName: 'a' });
    await expect(docs.writeExportFile(target!.id, { html: 42 } as unknown as typeof DOC)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(docs.printDocument({ title: 'x' } as unknown as typeof DOC)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('PDF and print in a hidden window of its own (FR-MD-13, Q-28)', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gitedit-export-test-'));
    dialogs.length = 0;
    fake.windows.length = 0;
    fake.country = 'DE';
    fake.documents = '/home/user/Documents';
    fake.load = () => Promise.resolve();
    fake.pdf = () => Promise.resolve(Buffer.from('%PDF-1.7 fake'));
    fake.print = (_w, _o, cb) => cb(true, '');
    fake.renameError = null;
  });
  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  /** A PDF target chosen in the Save dialog. */
  async function choosePdf(docs: ReturnType<typeof createWindowDocuments>, name = 'Deploy guide.pdf') {
    answer = { canceled: false, filePath: join(dir, name) };
    return (await docs.chooseExportFile({ format: 'pdf', suggestedName: 'Deploy guide' }))!;
  }
  /** Loading the page waits until the test lets it go on; resolves once the window started loading. */
  function holdLoading() {
    return new Promise<InstanceType<typeof fake.FakeWindow>>((started) => {
      fake.load = (w) =>
        new Promise<void>((_resolve, reject) => {
          w.abortLoad = reject;
          started(w);
        });
    });
  }
  const folderOf = (w: InstanceType<typeof fake.FakeWindow>) => dirname(fileURLToPath(w.url));

  it('makes the PDF without script, in a session that denies every permission and loads only its own document', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    const target = await choosePdf(docs);
    let duringLoad: Record<string, boolean> = {};
    fake.load = (w) => {
      const folder = folderOf(w);
      const id = w.webContents.id;
      duringLoad = {
        document: fake.allows({ url: w.url, webContentsId: id }),
        picture: fake.allows({ url: 'data:image/png;base64,AA', webContentsId: id, resourceType: 'image' }),
        otherFile: fake.allows({ url: pathToFileURL(join(folder, '..', 'secret.txt')).href, webContentsId: id }),
        website: fake.allows({ url: 'https://cdn.example/a.png', webContentsId: id, resourceType: 'image' }),
        otherWindow: fake.allows({ url: w.url, webContentsId: id + 1000 }),
        noWindow: fake.allows({ url: w.url }),
      };
      return Promise.resolve();
    };
    await docs.writeExportFile(target.id, DOC);
    expect(await readFile(join(dir, 'Deploy guide.pdf'), 'utf8')).toBe('%PDF-1.7 fake');
    expect(duringLoad).toEqual({ document: true, picture: true, otherFile: false, website: false, otherWindow: false, noWindow: false });

    const [w] = fake.windows;
    expect(w!.options).toMatchObject({
      show: false,
      webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
    });
    expect(fake.session.partitions).toEqual([{ name: 'gitedit-export', options: { cache: false } }]);
    const permission: boolean[] = [];
    fake.session.permissionRequest!(null, 'media', (ok) => permission.push(ok));
    expect(permission).toEqual([false]);
    expect(fake.session.permissionCheck!()).toBe(false);
    // No pop-ups and no navigation away from the document.
    expect(w!.webContents.openHandler!()).toEqual({ action: 'deny' });
    const navigation = { prevented: false, preventDefault: () => void (navigation.prevented = true) };
    w!.listeners.get('will-navigate')!(navigation);
    expect(navigation.prevented).toBe(true);
    // Afterwards the window, its temporary folder and its permission to load anything are gone.
    expect(w!.destroyed).toBe(true);
    expect(existsSync(folderOf(w!))).toBe(false);
    expect(fake.allows({ url: w!.url, webContentsId: w!.webContents.id })).toBe(false);
    expect(await readdir(dir)).toEqual(['Deploy guide.pdf']);
  });

  it('lets pictures from other websites in only when the document keeps them, and only pictures', async () => {
    let allowed: boolean[] = [];
    fake.load = (w) => {
      const id = w.webContents.id;
      allowed = [
        fake.allows({ url: 'https://cdn.example/a.png', webContentsId: id, resourceType: 'image' }),
        fake.allows({ url: 'https://cdn.example/a.css', webContentsId: id, resourceType: 'stylesheet' }),
        fake.allows({ url: 'http://cdn.example/a.png', webContentsId: id, resourceType: 'image' }),
      ];
      return Promise.resolve();
    };
    await renderPdf({ ...DOC, remoteImages: true });
    expect(allowed).toEqual([true, false, false]);
  });

  it('prints on Letter in the Americas’ Letter countries and on A4 elsewhere, tagged and with an outline', async () => {
    const asked: unknown[] = [];
    fake.pdf = (_w, o) => (asked.push(o), Promise.resolve(Buffer.from('%PDF')));
    for (const country of ['us', 'CA', 'DE', 'JP', '']) {
      fake.country = country;
      await renderPdf(DOC);
    }
    fake.country = () => {
      throw new Error('unknown');
    };
    await renderPdf(DOC);
    expect(asked.map((o) => (o as { pageSize: string }).pageSize)).toEqual(['Letter', 'Letter', 'A4', 'A4', 'A4', 'A4']);
    expect(asked[0]).toMatchObject({ printBackground: true, generateTaggedPDF: true, generateDocumentOutline: true });
  });

  it('prints the page as it is when a picture from another website has not come after 20 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = holdLoading();
    const pdf = renderPdf({ ...DOC, remoteImages: true });
    const w = await started;
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 1);
    expect(w.stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // Loading is stopped (Chromium then reports the load as aborted), and the page is printed anyway.
    expect(w.stopped).toBe(true);
    expect((await pdf).toString()).toBe('%PDF-1.7 fake');
    expect(w.destroyed).toBe(true);
  });

  it('says the page could not be prepared when it does not load, and the chosen file has to be chosen again', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    const target = await choosePdf(docs);
    fake.load = () => Promise.reject(new Error('ERR_FILE_NOT_FOUND (-6)'));
    const error = await docs.writeExportFile(target.id, DOC).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'IO_ERROR', message: 'The page could not be prepared for printing.' });
    expect((error as Error).cause).toMatchObject({ message: 'ERR_FILE_NOT_FOUND (-6)' });
    expect(fake.windows[0]!.destroyed).toBe(true);
    expect(existsSync(folderOf(fake.windows[0]!))).toBe(false);
    expect(await readdir(dir)).toEqual([]);
    await expect(docs.writeExportFile(target.id, DOC)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('says the PDF could not be made when Chromium fails to print it', async () => {
    fake.pdf = () => Promise.reject(new Error('Printing failed'));
    await expect(renderPdf(DOC)).rejects.toMatchObject({ code: 'IO_ERROR', message: 'The PDF could not be made.' });
    expect(fake.windows[0]!.destroyed).toBe(true);
  });

  it('cancels before, while and after the page loads: the window closes and no file is written', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    await writeFile(join(dir, 'Deploy guide.pdf'), 'earlier export');

    // Before: no window is even opened.
    const before = new AbortController();
    before.abort();
    await expect(docs.writeExportFile((await choosePdf(docs)).id, DOC, before.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.windows).toHaveLength(0);

    // While loading: the window is destroyed at once.
    const loading = new AbortController();
    const started = holdLoading();
    const write = docs.writeExportFile((await choosePdf(docs)).id, DOC, loading.signal);
    const w = await started;
    loading.abort();
    await expect(write).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(w.destroyed).toBe(true);
    expect(existsSync(folderOf(w))).toBe(false);

    // While printing: the PDF that still arrives is not written.
    const printing = new AbortController();
    fake.load = () => Promise.resolve();
    let destroyedOnAbort: boolean | undefined;
    fake.pdf = (pw) => {
      printing.abort();
      destroyedOnAbort = pw.destroyed;
      return Promise.resolve(Buffer.from('%PDF late'));
    };
    await expect(docs.writeExportFile((await choosePdf(docs)).id, DOC, printing.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(destroyedOnAbort).toBe(true);
    expect(await readFile(join(dir, 'Deploy guide.pdf'), 'utf8')).toBe('earlier export');
    expect(await readdir(dir)).toEqual(['Deploy guide.pdf']);
  });

  it('says why a file could not be written and leaves an earlier file whole, with no part file left', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    await writeFile(join(dir, 'Deploy guide.pdf'), 'earlier export');
    for (const [code, expected] of [
      ['EBUSY', { code: 'LOCKED', message: 'Deploy guide.pdf is open in another program.' }],
      ['EPERM', { code: 'PERMISSION_DENIED', message: 'GitEdit.md may not write Deploy guide.pdf.' }],
      ['EACCES', { code: 'PERMISSION_DENIED' }],
      ['ENOSPC', { code: 'IO_ERROR', message: 'The disk is full.' }],
      ['EIO', { code: 'IO_ERROR', message: 'Deploy guide.pdf could not be written.' }],
    ] as const) {
      fake.renameError = Object.assign(new Error(code), { code });
      await expect(docs.writeExportFile((await choosePdf(docs)).id, DOC)).rejects.toMatchObject(expected);
      expect(await readFile(join(dir, 'Deploy guide.pdf'), 'utf8')).toBe('earlier export');
      expect(await readdir(dir)).toEqual(['Deploy guide.pdf']);
    }
    // A folder that went away after the dialog.
    fake.renameError = null;
    answer = { canceled: false, filePath: join(dir, 'gone', 'page.html') };
    const html = (await docs.chooseExportFile({ format: 'html', suggestedName: 'page' }))!;
    await expect(docs.writeExportFile(html.id, DOC)).rejects.toMatchObject({ code: 'IO_ERROR', message: 'page.html could not be written.' });
  });

  it('opens the Save dialog in Documents, or wherever the system suggests when there is none', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    answer = { canceled: true };
    await docs.chooseExportFile({ format: 'pdf', suggestedName: 'Deploy guide' });
    fake.documents = null;
    await docs.chooseExportFile({ format: 'pdf', suggestedName: 'Deploy guide' });
    expect(dialogs.map((d) => d.defaultPath)).toEqual([join('/home/user/Documents', 'Deploy guide.pdf'), 'Deploy guide.pdf']);
    expect(dialogs[0]?.filters).toEqual([{ name: 'PDF document', extensions: ['pdf'] }]);
    // The dialog gave no path: nothing to write to.
    answer = { canceled: false };
    expect(await docs.chooseExportFile({ format: 'html', suggestedName: 'x' })).toBeNull();
  });

  it('prints through the system dialog; closing the dialog is no failure, a printer error is', async () => {
    const docs = createWindowDocuments({} as BrowserWindow);
    const asked: unknown[] = [];
    let result: [boolean, string] = [true, ''];
    fake.print = (_w, o, cb) => {
      asked.push(o);
      cb(...result);
    };
    await docs.printDocument(DOC);
    result = [false, 'Print job canceled'];
    await docs.printDocument(DOC);
    result = [false, 'Printer is offline'];
    await expect(docs.printDocument(DOC)).rejects.toMatchObject({ code: 'IO_ERROR', message: 'The page could not be printed (Printer is offline).' });
    expect(asked[0]).toEqual({ silent: false, printBackground: true });
    expect(fake.windows.every((w) => w.destroyed)).toBe(true);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(docs.printDocument(DOC, cancelled.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.windows).toHaveLength(3);
  });
});
