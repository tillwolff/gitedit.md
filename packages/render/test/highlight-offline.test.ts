import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShikiHighlighter } from '../src/index';
import { renderer, renderHtml } from './helpers';

/**
 * A grammar whose chunk does not load (the web app offline before the chunk was cached, F58: a failed language import
 * failed the page's render and surfaced as an uncaught error): Python fails to load until `failPython` is cleared.
 */
const state = vi.hoisted(() => ({ failPython: true }));
vi.mock('shiki/langs', async (importOriginal) => {
  const real = await importOriginal<typeof import('shiki/langs')>();
  return {
    ...real,
    bundledLanguagesInfo: real.bundledLanguagesInfo.map((l) =>
      l.id === 'python' ? { ...l, import: () => (state.failPython ? Promise.reject(new TypeError('Load failed')) : l.import()) } : l,
    ),
  };
});

afterEach(() => {
  state.failPython = true;
  vi.restoreAllMocks();
});

describe('code highlighting when a grammar does not load (FR-MD-06)', () => {
  it('load() never rejects and warns once; highlight() rejects for that grammar; a later use loads it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hl = createShikiHighlighter();
    await expect(hl.load(['python', 'ts'])).resolves.toBeUndefined();
    await expect(hl.load(['python'])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(hl.loadedLanguages()).toEqual(['typescript']);
    // Callers (the page renderer, the file preview) show it plain, each in its own way.
    await expect(hl.highlight('print("hi")', 'python')).rejects.toThrow('Load failed');
    expect(await hl.highlight('const x = 1', 'ts')).not.toContain('ge-code__plain');
    // Back online: the next use loads it.
    state.failPython = false;
    expect(await hl.highlight('print("hi")', 'python')).not.toContain('ge-code__plain');
    expect(hl.loadedLanguages()).toEqual(['typescript', 'python']);
  });

  it('renders the page with the code plain, and highlighted on the next render once the grammar loads', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = renderer();
    const page = '# Script\n\n```python\nprint("hi")\n```\n\n```ts\nconst x = 1\n```\n';
    const offline = await renderHtml(page, 'docs/script.md', r);
    expect(offline).toContain('print(&quot;hi&quot;)');
    expect(offline.match(/ge-code__plain/g)).toHaveLength(1);
    // The plain block was not cached: the same text renders highlighted now.
    state.failPython = false;
    const online = await renderHtml(page, 'docs/script.md', r);
    expect(online).not.toContain('ge-code__plain');
  });
});
