import { GitEditError, isGitEditError } from '@gitedit/platform';
import type { AppServices, ExportFileTarget, ExportFormat } from '../services/types';
import { showError, showInfo, structureToasts } from '../dialogs/structure/flow';
import { buildPagesDocument, type ExportPageRef } from './document';

/**
 * Print and export (FR-MD-13) from the page menu (this page) and the tree's context menu (a page or folder and every page
 * below it). Export first asks where to save (the Save dialog, opened at the title as the file name), then builds the
 * document and writes it; a message names the saved file. Print builds the document and opens the system's print
 * dialog; so does Export as PDF where the shell saves PDFs from there (the web app), after saying to choose Save as PDF. While it works a message says so, with Cancel; one runs at a time. A page of a folder that cannot be read is
 * left out and named. Failures show as an error message with the usual guidance.
 */
export interface ExportRequest {
  /** The document's title: the page's, or the folder's. */
  readonly title: string;
  readonly pages: readonly ExportPageRef[];
}

const FORMAT_LABEL: Readonly<Record<ExportFormat, string>> = { pdf: 'PDF', html: 'HTML' };

/** A file name from a title: characters Windows, macOS and Linux refuse become spaces; never empty. */
export function exportFileName(title: string, format: ExportFormat): string {
  const base = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 120)
    .trim();
  return `${base || 'Export'}.${format}`;
}

/** The export or print that is running: one at a time, a second asks to wait. */
let running: { readonly label: string } | null = null;

/**
 * Runs one export or print: a toast says it is working, with Cancel (the build and main's PDF stop; nothing is written),
 * and a second run while one is going only says to wait. A cancelled run ends quietly; other failures show an error.
 */
async function runOutput(label: string, pages: number, work: (signal: AbortSignal) => Promise<void>): Promise<void> {
  if (running) {
    showInfo(`${running.label} is still running`, 'Wait until it has finished, or cancel it.');
    return;
  }
  const controller = new AbortController();
  running = { label };
  const toast = structureToasts.add({
    title: `${label}…`,
    ...(pages > 1 ? { description: `${pages} pages` } : {}),
    action: { label: 'Cancel', onAction: () => controller.abort() },
  });
  try {
    await work(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted && !isGitEditError(error, 'CANCELLED')) showError(error);
  } finally {
    running = null;
    structureToasts.close(toast);
  }
}

/** The pages left out of an export, for its message (`Left out: Setup, Testing`). */
function leftOut(skipped: readonly ExportPageRef[]): string {
  if (skipped.length === 0) return '';
  const names = skipped.slice(0, 3).map((p) => p.title || p.path);
  const more = skipped.length > 3 ? ` and ${skipped.length - 3} more` : '';
  return `${skipped.length === 1 ? 'This page could not be read and was left out' : 'These pages could not be read and were left out'}: ${names.join(', ')}${more}.`;
}

export async function exportPages(services: AppServices, request: ExportRequest, format: ExportFormat): Promise<void> {
  const documents = services.system.documents;
  if (running) {
    showInfo(`${running.label} is still running`, 'Wait until it has finished, or cancel it.');
    return;
  }
  let target: ExportFileTarget | null;
  try {
    if (!documents) throw new GitEditError('UNSUPPORTED', 'This app cannot save documents.');
    if (request.pages.length === 0) throw new GitEditError('NOT_FOUND', 'There are no pages to export here.');
    // In a browser a PDF is saved from the print dialog (F57).
    if (format === 'pdf' && documents.pdf === 'print') {
      await printPdf(services, request);
      return;
    }
    target = await documents.chooseExportFile({ format, suggestedName: exportFileName(request.title, format) });
  } catch (error) {
    showError(error);
    return;
  }
  if (!target) return;
  const chosen = target;
  await runOutput(`Exporting “${request.title}” as ${FORMAT_LABEL[format]}`, request.pages.length, async (signal) => {
    const built = await buildPagesDocument(services, { ...request, signal });
    await documents.writeExportFile(chosen, built.document, { signal });
    if (built.skipped.length)
      structureToasts.show({
        title: `Exported “${request.title}” as ${FORMAT_LABEL[format]}`,
        description: `${chosen.name}. ${leftOut(built.skipped)}`,
        tone: 'error',
      });
    else showInfo(`Exported “${request.title}” as ${FORMAT_LABEL[format]}`, chosen.name);
  });
}

/** Export as PDF where the shell saves PDFs from the print dialog (`DocumentOutputService.pdf: 'print'`, the web app). */
async function printPdf(services: AppServices, request: ExportRequest): Promise<void> {
  const documents = services.system.documents!;
  await runOutput(`Exporting “${request.title}” as PDF`, request.pages.length, async (signal) => {
    const built = await buildPagesDocument(services, { ...request, signal });
    if (built.skipped.length) structureToasts.show({ title: 'Some pages were left out', description: leftOut(built.skipped), tone: 'error' });
    showInfo('Choose “Save as PDF” in the print dialog', `The browser saves “${request.title}” as a PDF from there.`);
    await documents.print(built.document, { signal });
  });
}

export async function printPages(services: AppServices, request: ExportRequest): Promise<void> {
  const documents = services.system.documents;
  if (!documents || request.pages.length === 0) {
    showError(documents ? new GitEditError('NOT_FOUND', 'There are no pages to print here.') : new GitEditError('UNSUPPORTED', 'This app cannot print.'));
    return;
  }
  await runOutput(`Preparing “${request.title}” for printing`, request.pages.length, async (signal) => {
    const built = await buildPagesDocument(services, { ...request, signal });
    if (built.skipped.length) structureToasts.show({ title: 'Some pages were left out', description: leftOut(built.skipped), tone: 'error' });
    await documents.print(built.document, { signal });
  });
}
