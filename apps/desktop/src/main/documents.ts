import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, session, type Session } from 'electron';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import type { ExportDocumentWire, ExportFileTargetWire, ExportFormatWire } from '@gitedit/platform-electron';

/**
 * Print and export (FR-MD-13, MainApi v11) for one window: the Save dialog, writing the HTML or a PDF of it, printing.
 *
 * The renderer never names a path: `chooseExportFile` keeps the file the user picked in the native dialog and returns
 * an id, which `writeExportFile` takes once. The document is the app's own self-contained HTML (no script); for a PDF or
 * print, main loads it from a private temporary folder into a hidden window with JavaScript off, in a session of its
 * own whose requests may only reach that folder and `data:` URLs (`https:` pictures too when the document keeps one,
 * Q-28), and with every permission denied. Pictures from other websites get {@link LOAD_TIMEOUT_MS}; then loading
 * stops and the page is printed as it is. A cancelled call (its `AbortSignal`) closes the window. Files are written
 * next to the target and renamed into place, so a failed write leaves an earlier file whole. The paper size follows the
 * user's country (Letter in the Americas' Letter countries, A4 elsewhere).
 */
export const EXPORT_FORMATS: readonly ExportFormatWire[] = ['pdf', 'html'];

/** The longest document main accepts, in characters (the renderer keeps its pictures under a budget of its own first). */
export const MAX_EXPORT_CHARS = 400 * 1024 * 1024;

/** How long the export window waits for pictures from other websites before it prints what it has. */
export const LOAD_TIMEOUT_MS = 20_000;

const FILTERS: Record<ExportFormatWire, { name: string; extensions: string[] }> = {
  pdf: { name: 'PDF document', extensions: ['pdf'] },
  html: { name: 'Web page', extensions: ['html', 'htm'] },
};

/** Countries that print on US Letter (the rest of the world uses A4). */
const LETTER_COUNTRIES = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'GT', 'CR', 'PA', 'SV', 'DO', 'PR', 'BZ', 'NI', 'HN']);

/** A safe file name for the Save dialog: no folder parts, nothing Windows refuses, the format's extension. */
export function safeExportName(suggested: string, format: ExportFormatWire): string {
  const ext = `.${format}`;
  let base = typeof suggested === 'string' ? suggested : '';
  // The last part after a `/` or `\` (not `path.basename`: on Windows it reads `a:` as a drive and drops it).
  base = base.slice(Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\')) + 1);
  if (extname(base).toLowerCase() === ext || (format === 'html' && extname(base).toLowerCase() === '.htm')) base = base.slice(0, -extname(base).length);
  base = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 120)
    .trim();
  // Device names Windows reserves (`CON`, `NUL.pdf`, …).
  if (!base || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base = `Export${base ? ` ${base}` : ''}`;
  return base + ext;
}

/** The chosen path with the format's extension (a name typed without it gets it). */
export function withExtension(path: string, format: ExportFormatWire): string {
  const ext = extname(path).toLowerCase();
  if (ext === `.${format}` || (format === 'html' && ext === '.htm')) return path;
  return `${path}.${format}`;
}

/** `child` is `folder` or inside it (case-insensitive on Windows and macOS). */
function inside(folder: string, child: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin' ? (p: string) => p.toLowerCase() : (p: string) => p;
  const rel = relative(fold(folder), fold(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Whether the export window may make a request for `url`: files in its own temporary folder (the document), `data:`,
 * and `https:` pictures when the document keeps one.
 */
export function exportRequestAllowed(url: string, o: { readonly folder: string; readonly remoteImages: boolean; readonly resourceType?: string }): boolean {
  if (url.startsWith('data:')) return true;
  if (url.startsWith('file:')) {
    try {
      return inside(o.folder, fileURLToPath(url));
    } catch {
      return false;
    }
  }
  return o.remoteImages && o.resourceType === 'image' && /^https:\/\//i.test(url);
}

function checkDocument(doc: ExportDocumentWire): void {
  if (!doc || typeof doc.html !== 'string' || typeof doc.title !== 'string') throw new GitEditError('INVALID_ARGUMENT', 'The document to export is not valid.');
  if (doc.html.length > MAX_EXPORT_CHARS)
    throw new GitEditError('TOO_LARGE', 'The document is too large to export. Export fewer pages at once.', { details: { reason: 'export' } });
}

function cancelled(): GitEditError {
  return new GitEditError('CANCELLED', 'The export was cancelled.');
}

/** Electron's failures as the app's errors (`IO_ERROR` with the cause); the app's own errors stay as they are. */
function asExportError(error: unknown, message: string): GitEditError {
  return isGitEditError(error) ? error : new GitEditError('IO_ERROR', message, { cause: error });
}

let exportSession: Session | null = null;
/** What each export window may load, by its `webContents` id. */
const windowsAllowed = new Map<number, { readonly folder: string; readonly remoteImages: boolean }>();

/** The export windows' session: in memory, every permission denied, requests filtered by {@link exportRequestAllowed}. */
function exportSessionOf(): Session {
  if (exportSession) return exportSession;
  const ses = session.fromPartition('gitedit-export', { cache: false });
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, callback) => {
    const a = details.webContentsId === undefined ? undefined : windowsAllowed.get(details.webContentsId);
    callback({ cancel: !a || !exportRequestAllowed(details.url, { ...a, resourceType: details.resourceType }) });
  });
  exportSession = ses;
  return ses;
}

/** Loads `doc` into a hidden window without script and hands it to `use`; the window and the file go afterwards. */
async function withDocumentWindow<T>(doc: ExportDocumentWire, signal: AbortSignal | undefined, use: (win: BrowserWindow) => Promise<T>): Promise<T> {
  if (signal?.aborted) throw cancelled();
  const dir = await mkdtemp(join(tmpdir(), 'gitedit-export-'));
  const file = join(dir, 'document.html');
  let win: BrowserWindow | null = null;
  const onAbort = () => {
    if (win && !win.isDestroyed()) win.destroy();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await writeFile(file, doc.html, 'utf8');
    const w = new BrowserWindow({
      show: false,
      width: 1024,
      height: 1400,
      webPreferences: {
        session: exportSessionOf(),
        javascript: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    win = w;
    const contentsId = w.webContents.id;
    windowsAllowed.set(contentsId, { folder: dir, remoteImages: doc.remoteImages === true });
    w.on('closed', () => windowsAllowed.delete(contentsId));
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    // `load` waits for every picture: one from a website that never answers must not hold the export for ever.
    const loading = w.loadURL(pathToFileURL(file).href).then(
      () => null,
      (error: unknown) => ({ error }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), LOAD_TIMEOUT_MS)));
    const first = await Promise.race([loading, late]);
    clearTimeout(timer);
    if (first === 'late') {
      if (!w.isDestroyed()) w.webContents.stop();
      await loading;
    } else if (first && !signal?.aborted) throw asExportError(first.error, 'The page could not be prepared for printing.');
    if (signal?.aborted || w.isDestroyed()) throw cancelled();
    return await use(w);
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    throw asExportError(error, 'The page could not be prepared for printing.');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (win && !win.isDestroyed()) win.destroy();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function pageSize(): 'A4' | 'Letter' {
  let country = '';
  try {
    country = app.getLocaleCountryCode();
  } catch {
    /* unknown */
  }
  return LETTER_COUNTRIES.has(country.toUpperCase()) ? 'Letter' : 'A4';
}

/** The PDF of `doc` (Chromium's printing: tagged, with the headings as its outline). */
export function renderPdf(doc: ExportDocumentWire, signal?: AbortSignal): Promise<Buffer> {
  checkDocument(doc);
  return withDocumentWindow(doc, signal, (win) =>
    win.webContents
      .printToPDF({ printBackground: true, pageSize: pageSize(), generateTaggedPDF: true, generateDocumentOutline: true })
      .catch((error: unknown) => {
        throw asExportError(error, 'The PDF could not be made.');
      }),
  );
}

/** Writes `bytes` next to `path` first and renames it into place: a failed write leaves an earlier file whole. */
async function writeWhole(path: string, bytes: string | Buffer): Promise<void> {
  const part = join(dirname(path), `.${basename(path)}.${randomUUID().slice(0, 8)}.part`);
  try {
    await writeFile(part, bytes);
    await rename(part, path);
  } catch (error) {
    await rm(part, { force: true }).catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') throw new GitEditError('PERMISSION_DENIED', `GitEdit.md may not write ${basename(path)}.`, { cause: error });
    if (code === 'EBUSY') throw new GitEditError('LOCKED', `${basename(path)} is open in another program.`, { cause: error });
    if (code === 'ENOSPC') throw new GitEditError('IO_ERROR', 'The disk is full.', { cause: error });
    throw new GitEditError('IO_ERROR', `${basename(path)} could not be written.`, { cause: error });
  }
}

export interface WindowDocuments {
  chooseExportFile(o: { readonly format: ExportFormatWire; readonly suggestedName: string }): Promise<ExportFileTargetWire | null>;
  writeExportFile(id: string, doc: ExportDocumentWire, signal?: AbortSignal): Promise<void>;
  printDocument(doc: ExportDocumentWire, signal?: AbortSignal): Promise<void>;
}

/** The export calls of one window ({@link WindowDocuments}; MainApi v11). */
export function createWindowDocuments(win: BrowserWindow): WindowDocuments {
  const targets = new Map<string, { readonly path: string; readonly format: ExportFormatWire }>();
  return {
    async chooseExportFile(o) {
      const format = o?.format;
      if (!EXPORT_FORMATS.includes(format)) throw new GitEditError('INVALID_ARGUMENT', 'Unknown export format.');
      let folder = '';
      try {
        folder = app.getPath('documents');
      } catch {
        /* the dialog's own default */
      }
      const name = safeExportName(o.suggestedName, format);
      const r = await dialog.showSaveDialog(win, {
        title: format === 'pdf' ? 'Export as PDF' : 'Export as HTML',
        buttonLabel: 'Export',
        defaultPath: folder ? join(folder, name) : name,
        filters: [FILTERS[format]],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      if (r.canceled || !r.filePath) return null;
      const path = withExtension(r.filePath, format);
      const id = randomUUID();
      targets.set(id, { path, format });
      return { id, name: basename(path), format };
    },
    async writeExportFile(id, doc, signal) {
      const target = typeof id === 'string' ? targets.get(id) : undefined;
      if (!target) throw new GitEditError('NOT_FOUND', 'Choose where to save the file again.');
      targets.delete(id);
      checkDocument(doc);
      const bytes = target.format === 'pdf' ? await renderPdf(doc, signal) : doc.html;
      if (signal?.aborted) throw cancelled();
      await writeWhole(target.path, bytes);
    },
    async printDocument(doc, signal) {
      checkDocument(doc);
      await withDocumentWindow(
        doc,
        signal,
        (w) =>
          new Promise<void>((resolve, reject) => {
            w.webContents.print({ silent: false, printBackground: true }, (ok, reason) => {
              // Cancelling the dialog is no failure.
              if (ok || /cancel/i.test(reason)) resolve();
              else reject(new GitEditError('IO_ERROR', `The page could not be printed (${reason}).`));
            });
          }),
      );
    },
  };
}
