import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, session, type Session } from 'electron';
import { GitEditError } from '@gitedit/platform';
import type { ExportDocumentWire, ExportFileTargetWire, ExportFormatWire } from '@gitedit/platform-electron';

/**
 * Print and export (FR-MD-13, MainApi v11) for one window: the Save dialog, writing the HTML or a PDF of it, printing.
 *
 * The renderer never names a path: `chooseExportFile` keeps the file the user picked in the native dialog and returns
 * an id, which `writeExportFile` takes once. The document is the app's own self-contained HTML (no script); for a PDF or
 * print, main loads it from a private temporary file into a hidden window with JavaScript off, in a session of its own
 * whose requests may only reach that file and `data:` URLs (`https:` pictures too when the user lets images from other
 * websites load, Q-28), and with every permission denied. The paper size follows the user's country (Letter in the
 * Americas' Letter countries, A4 elsewhere).
 */
export const EXPORT_FORMATS: readonly ExportFormatWire[] = ['pdf', 'html'];

/** The largest document main accepts (an export with many pictures is large, but not this large). */
export const MAX_EXPORT_BYTES = 512 * 1024 * 1024;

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
  base = basename(base.replace(/\\/g, '/'));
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

/** Whether the export window may make a request for `url` (the document itself, `data:`, remote pictures if allowed). */
export function exportRequestAllowed(
  url: string,
  o: { readonly documentUrl: string; readonly remoteImages: boolean; readonly resourceType?: string },
): boolean {
  if (url === o.documentUrl) return true;
  if (url.startsWith('data:')) return true;
  if (o.remoteImages && o.resourceType === 'image' && /^https?:\/\//i.test(url)) return true;
  return false;
}

function checkDocument(doc: ExportDocumentWire): void {
  if (!doc || typeof doc.html !== 'string' || typeof doc.title !== 'string') throw new GitEditError('INVALID_ARGUMENT', 'The document to export is not valid.');
  if (doc.html.length > MAX_EXPORT_BYTES) throw new GitEditError('TOO_LARGE', 'The document is too large to export.');
}

let exportSession: Session | null = null;
let allowed: { documentUrl: string; remoteImages: boolean } | null = null;

/** The export windows' session: in memory, every permission denied, requests filtered by {@link exportRequestAllowed}. */
function exportSessionOf(): Session {
  if (exportSession) return exportSession;
  const ses = session.fromPartition('gitedit-export', { cache: false });
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, callback) => {
    const a = allowed;
    callback({ cancel: !a || !exportRequestAllowed(details.url, { ...a, resourceType: details.resourceType }) });
  });
  exportSession = ses;
  return ses;
}

/** One render at a time (the request filter allows one document). */
let queue: Promise<unknown> = Promise.resolve();

/** Loads `doc` into a hidden window without script and hands it to `use`; the window and the file go afterwards. */
function withDocumentWindow<T>(doc: ExportDocumentWire, use: (win: BrowserWindow) => Promise<T>): Promise<T> {
  const run = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-export-'));
    const file = join(dir, 'document.html');
    let win: BrowserWindow | null = null;
    try {
      await writeFile(file, doc.html, 'utf8');
      const documentUrl = pathToFileURL(file).href;
      allowed = { documentUrl, remoteImages: doc.remoteImages === true };
      win = new BrowserWindow({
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
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (e) => e.preventDefault());
      await win.loadURL(documentUrl);
      return await use(win);
    } finally {
      allowed = null;
      if (win && !win.isDestroyed()) win.destroy();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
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
export function renderPdf(doc: ExportDocumentWire): Promise<Buffer> {
  checkDocument(doc);
  return withDocumentWindow(doc, (win) =>
    win.webContents.printToPDF({ printBackground: true, pageSize: pageSize(), generateTaggedPDF: true, generateDocumentOutline: true }),
  );
}

export interface WindowDocuments {
  chooseExportFile(o: { readonly format: ExportFormatWire; readonly suggestedName: string }): Promise<ExportFileTargetWire | null>;
  writeExportFile(id: string, doc: ExportDocumentWire): Promise<void>;
  printDocument(doc: ExportDocumentWire): Promise<void>;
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
    async writeExportFile(id, doc) {
      const target = typeof id === 'string' ? targets.get(id) : undefined;
      if (!target) throw new GitEditError('NOT_FOUND', 'Choose where to save the file again.');
      targets.delete(id);
      checkDocument(doc);
      const bytes = target.format === 'pdf' ? await renderPdf(doc) : doc.html;
      try {
        await writeFile(target.path, bytes);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM') throw new GitEditError('PERMISSION_DENIED', `GitEdit.md may not write ${basename(target.path)}.`);
        if (code === 'EBUSY') throw new GitEditError('LOCKED', `${basename(target.path)} is open in another program.`);
        if (code === 'ENOSPC') throw new GitEditError('IO_ERROR', 'The disk is full.');
        throw new GitEditError('IO_ERROR', `${basename(target.path)} could not be written.`);
      }
    },
    async printDocument(doc) {
      checkDocument(doc);
      await withDocumentWindow(
        doc,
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
