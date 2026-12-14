import { describe, expect, it } from 'vitest';
import { precacheList, type AssetInfo, type ChunkInfo } from '../precache';

const chunk = (fileName: string, o: Partial<ChunkInfo> = {}): ChunkInfo => ({
  type: 'chunk',
  fileName,
  isEntry: false,
  isDynamicEntry: false,
  facadeModuleId: null,
  imports: [],
  ...o,
});
const asset = (fileName: string): AssetInfo => ({ type: 'asset', fileName });
const bundleOf = (...items: (ChunkInfo | AssetInfo)[]) => Object.fromEntries(items.map((i) => [i.fileName, i]));

describe('precacheList (what the service worker caches at install)', () => {
  const bundle = bundleOf(
    chunk('assets/index-a.js', { isEntry: true, facadeModuleId: '/repo/apps/web/src/main.tsx', imports: ['assets/react-b.js'] }),
    chunk('assets/react-b.js'),
    chunk('sw.js', { isEntry: true, facadeModuleId: '/repo/apps/web/src/sw.ts' }),
    // A screen of our own and the third-party chunk it imports statically.
    chunk('assets/PageScreen-c.js', {
      isDynamicEntry: true,
      facadeModuleId: '/repo/packages/app/src/screens/page/PageScreen.tsx',
      imports: ['assets/shiki-core-d.js'],
    }),
    chunk('assets/shiki-core-d.js'),
    // Lazily loaded third-party chunks: first use.
    chunk('assets/cpp-e.js', { isDynamicEntry: true, facadeModuleId: '/repo/node_modules/.pnpm/@shikijs+langs/node_modules/@shikijs/langs/dist/cpp.mjs' }),
    chunk('assets/pdf-f.js', { isDynamicEntry: true, facadeModuleId: 'C:\\repo\\node_modules\\pdfjs-dist\\build\\pdf.mjs' }),
    asset('index.html'),
    asset('assets/index-g.css'),
    asset('assets/geist-latin-wght-normal-h.woff2'),
    asset('assets/KaTeX_Main-Regular-i.woff2'),
    asset('assets/harper-j.wasm'),
    asset('assets/pdf.worker.min-k.mjs'),
    asset('assets/repo.worker-l.js'),
    asset('assets/index-a.js.map'),
  );

  it('takes the shell, our own screens and what they import, styles, the app font and our workers', () => {
    expect(precacheList(bundle, 'assets/index-a.js', ['/favicon.svg', '/manifest.webmanifest'])).toEqual([
      '/assets/PageScreen-c.js',
      '/assets/geist-latin-wght-normal-h.woff2',
      '/assets/index-a.js',
      '/assets/index-g.css',
      '/assets/react-b.js',
      '/assets/repo.worker-l.js',
      '/assets/shiki-core-d.js',
      '/favicon.svg',
      '/index.html',
      '/manifest.webmanifest',
    ]);
  });

  it('refuses a bundle without the named entry', () => {
    expect(() => precacheList(bundle, 'assets/missing.js', [])).toThrow(/entry chunk/);
  });
});
