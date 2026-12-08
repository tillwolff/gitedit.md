import { GitEditError } from '@gitedit/platform';
import type { AppServices, ExportFormat } from '../services/types';
import { showError, showInfo } from '../dialogs/structure/flow';
import { buildPagesDocument, type ExportPageRef } from './document';

/**
 * Print and export (FR-MD-13) from the page menu (this page) and the tree's context menu (a page or folder and every page
 * below it). Export first asks where to save (the Save dialog, opened at the title as the file name), then builds the
 * document and writes it; a message names the saved file. Print builds the document and opens the system's print
 * dialog. Failures show as an error message with the usual guidance.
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

export async function exportPages(services: AppServices, request: ExportRequest, format: ExportFormat): Promise<void> {
  const documents = services.system.documents;
  try {
    if (!documents) throw new GitEditError('UNSUPPORTED', 'This app cannot save documents.');
    if (request.pages.length === 0) throw new GitEditError('NOT_FOUND', 'There are no pages to export here.');
    const target = await documents.chooseExportFile({ format, suggestedName: exportFileName(request.title, format) });
    if (!target) return;
    const doc = await buildPagesDocument(services, request);
    await documents.writeExportFile(target, doc);
    showInfo(`Exported “${request.title}” as ${FORMAT_LABEL[format]}`, target.name);
  } catch (error) {
    showError(error);
  }
}

export async function printPages(services: AppServices, request: ExportRequest): Promise<void> {
  const documents = services.system.documents;
  try {
    if (!documents) throw new GitEditError('UNSUPPORTED', 'This app cannot print.');
    if (request.pages.length === 0) throw new GitEditError('NOT_FOUND', 'There are no pages to print here.');
    await documents.print(await buildPagesDocument(services, request));
  } catch (error) {
    showError(error);
  }
}
