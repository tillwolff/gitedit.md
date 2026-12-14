import { describe, expect, it } from 'vitest';
import { firstLoadReport, formatFirstLoad, gzipSize, type BudgetChunk } from '../first-load';
import type { AssetInfo } from '../precache';

const chunk = (fileName: string, o: Partial<BudgetChunk> = {}): BudgetChunk => ({
  type: 'chunk',
  fileName,
  isEntry: false,
  isDynamicEntry: false,
  facadeModuleId: null,
  imports: [],
  ...o,
});
const asset = (fileName: string): AssetInfo => ({ type: 'asset', fileName });
const bundleOf = (...items: (BudgetChunk | AssetInfo)[]) => Object.fromEntries(items.map((i) => [i.fileName, i]));
const KB = 1024;

/** Every file weighs 10 KB, the entry 100 KB. */
const sizeOf = (f: string) => (f === 'assets/index-a.js' ? 100 * KB : 10 * KB);
const budget = { startPage: 200 * KB, precache: 300 * KB };

describe('firstLoadReport (the first-load budget, F58)', () => {
  const base = [
    chunk('assets/index-a.js', { isEntry: true, imports: ['assets/react-b.js'], viteMetadata: { importedCss: new Set(['assets/index-c.css']) } }),
    chunk('assets/react-b.js'),
    chunk('assets/PageScreen-d.js', { isDynamicEntry: true, viteMetadata: { importedCss: new Set(['assets/PageScreen-e.css']) } }),
    asset('index.html'),
    asset('assets/index-c.css'),
    asset('assets/PageScreen-e.css'),
    asset('assets/geist-latin-wght-normal-f.woff2'),
    asset('assets/geist-cyrillic-wght-normal-g.woff2'),
  ];
  const precache = ['/index.html', '/assets/index-a.js', '/assets/react-b.js', '/assets/index-c.css', '/assets/PageScreen-d.js', '/favicon.svg'];

  it('measures the start page (entry, static imports, their styles, the Latin app font) and the precache', () => {
    const report = firstLoadReport(bundleOf(...base), 'assets/index-a.js', precache, sizeOf, budget);
    expect(report.problems).toEqual([]);
    expect(report.startPage.files).toEqual([
      'assets/geist-latin-wght-normal-f.woff2',
      'assets/index-a.js',
      'assets/index-c.css',
      'assets/react-b.js',
      'index.html',
    ]);
    expect(report.startPage.gzipBytes).toBe(140 * KB);
    expect(report.precache).toEqual({ files: 6, gzipBytes: 150 * KB });
    expect(formatFirstLoad(report, budget)).toBe('first load (gzip): start page 140 KB of 200 KB, precache 150 KB of 300 KB (6 files)');
  });

  it('fails over budget', () => {
    const report = firstLoadReport(bundleOf(...base), 'assets/index-a.js', precache, sizeOf, { startPage: 100 * KB, precache: 100 * KB });
    expect(report.problems).toHaveLength(2);
    expect(report.problems[0]).toMatch(/^The start page needs 140 KB \(gzip\), over its budget of 100 KB/);
    expect(report.problems[1]).toMatch(/^The service worker precaches 150 KB \(gzip\), over its budget of 100 KB/);
  });

  it('fails when a first-use part is on the start page or precached', () => {
    const bundle = bundleOf(
      ...base.map((c) => (c.fileName === 'assets/react-b.js' ? chunk('assets/react-b.js', { imports: ['assets/pdf-h.js'] }) : c)),
      chunk('assets/pdf-h.js', { moduleIds: ['/r/node_modules/pdfjs-dist/build/pdf.mjs'] }),
      asset('assets/harper_wasm_slim_bg-i.wasm'),
    );
    const report = firstLoadReport(bundle, 'assets/index-a.js', [...precache, '/assets/harper_wasm_slim_bg-i.wasm'], sizeOf, budget);
    expect(report.problems).toEqual([
      'pdf.js is on the start page: assets/react-b.js imports assets/pdf-h.js statically. Load it with import() where it is used.',
      'Harper is precached (assets/harper_wasm_slim_bg-i.wasm); it must load on first use only.',
    ]);
  });

  it('fails when a precached screen imports a first-use part statically (it would not open offline)', () => {
    const bundle = bundleOf(
      ...base.map((c) =>
        c.fileName === 'assets/PageScreen-d.js' ? chunk('assets/PageScreen-d.js', { isDynamicEntry: true, imports: ['assets/mathjax-j.js'] }) : c,
      ),
      chunk('assets/mathjax-j.js', { moduleIds: ['/r/node_modules/@mathjax/src/mjs/core/MathItem.js'] }),
    );
    const report = firstLoadReport(bundle, 'assets/index-a.js', precache, sizeOf, budget);
    expect(report.problems).toEqual([
      'assets/PageScreen-d.js imports MathJax (assets/mathjax-j.js) statically, so it would not open offline. Load MathJax with import() where it is used.',
    ]);
  });

  it('measures gzip as nginx sends it (level 6)', () => {
    expect(gzipSize('a'.repeat(10_000))).toBeLessThan(100);
    expect(gzipSize(new Uint8Array(10))).toBeGreaterThan(10);
  });
});
