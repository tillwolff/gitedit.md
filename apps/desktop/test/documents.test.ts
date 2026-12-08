import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createWindowDocuments, exportRequestAllowed, safeExportName, withExtension } from '../src/main/documents';

const dialogs: { defaultPath?: string; filters?: unknown }[] = [];
let answer: { canceled: boolean; filePath?: string } = { canceled: true };

// `documents.ts` runs in Electron's main process: the Save dialog answers what a test sets; HTML needs no window.
vi.mock('electron', () => ({
  app: { getPath: () => '/home/user/Documents', getLocaleCountryCode: () => 'DE' },
  dialog: {
    showSaveDialog: async (_win: unknown, o: { defaultPath?: string; filters?: unknown }) => {
      dialogs.push(o);
      return answer;
    },
  },
  session: {},
  BrowserWindow: class {},
}));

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
