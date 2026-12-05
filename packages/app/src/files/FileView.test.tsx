import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { buildFilePreview, fileTypeOf } from '@gitedit/preview';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { FilePreviewView } from '../services/types';
import { FileView } from './FileView';

/** Windows-1252 bytes of a string in the Latin-1 range, as Excel's "CSV (Comma delimited)" writes it on Windows. */
const cp1252 = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
const NOTE = 'This file is not saved as UTF-8, so it is shown as Windows-1252 (Western European).';

async function show(path: string, bytes: Uint8Array) {
  const view: FilePreviewView = { path, rev: null, type: fileTypeOf(path), size: bytes.length, url: '', content: await buildFilePreview(path, bytes) };
  render(
    <ServicesProvider services={createMockServices({ startWithRepository: true, latencyMs: 0 })}>
      <FileView view={view} variant="page" />
    </ServicesProvider>,
  );
}

afterEach(() => cleanup());

describe('files that are not UTF-8 (FR-ASSET-12)', () => {
  it('a CSV saved by Excel on Windows shows as a table with a note on its character set', async () => {
    // Regression: "This file is not text that GitEdit can read." for any Excel CSV with an umlaut or accent.
    await show('docs/data/kunden.csv', cp1252('Name;Stadt;Betrag\r\nMüller;Köln;12,50\r\nJosé;Málaga;3,00\r\n'));
    expect(await screen.findByText(NOTE)).toBeTruthy();
    expect(screen.getByRole('table', { name: 'kunden.csv' })).toBeTruthy();
    expect(screen.queryByTestId('file-no-preview')).toBeNull();
  });

  it('a text file in the Windows code page says so; a UTF-8 one does not', async () => {
    await show('notes/readme.txt', cp1252('Größe: 3 m²\n'));
    expect(await screen.findByText(NOTE)).toBeTruthy();
    cleanup();
    await show('notes/readme.txt', new TextEncoder().encode('Größe: 3 m²\n'));
    await screen.findByText(/Größe/);
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
