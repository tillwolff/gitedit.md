import { describe, expect, it, vi } from 'vitest';
import { createShikiHighlighter, plainCodeHtml } from '../src/index';

/**
 * A grammar whose chunk does not load (the web app offline before the chunk was cached, F58: WebKit reported every
 * failed language import as an uncaught error): Python fails to load once, then loads.
 */
let failPython = true;
vi.mock('shiki/langs', async (importOriginal) => {
  const real = await importOriginal<typeof import('shiki/langs')>();
  return {
    ...real,
    bundledLanguagesInfo: real.bundledLanguagesInfo.map((l) =>
      l.id === 'python' ? { ...l, import: () => (failPython ? Promise.reject(new TypeError('Load failed')) : l.import()) } : l,
    ),
  };
});

describe('code highlighting when a grammar does not load (FR-MD-06)', () => {
  it('shows the code plain, never fails, and loads the grammar on a later use', async () => {
    const hl = createShikiHighlighter();
    await expect(hl.load(['python', 'ts'])).resolves.toBeUndefined();
    expect(hl.loadedLanguages()).toEqual(['typescript']);
    expect(await hl.highlight('print("hi")', 'python')).toBe(plainCodeHtml('print("hi")'));
    // The other languages are unaffected.
    expect(await hl.highlight('const x = 1', 'ts')).toContain('class="shiki');
    // Back online: the next use loads it.
    failPython = false;
    expect(await hl.highlight('print("hi")', 'python')).toContain('class="shiki');
    expect(hl.loadedLanguages()).toEqual(['typescript', 'python']);
  });
});
