// Vite build of the Word and PowerPoint viewer page (`src/viewer/`, D-40), served by the desktop main process on
// `gitedit-render://office/` (the render sandbox scheme, its own host, its own CSP):
//
//   import { viewerViteConfig } from '@gitedit/preview/vite.viewer.config';
//   await build(viewerViteConfig({ outDir: resolve(root, 'dist/office-viewer'), appOrigins: ['app://gitedit'] }));
//   handleRenderProtocol(ses, { ..., officeDir: join(here, '../office-viewer'), appOrigins });
//
// and the app creates its frames on `OFFICE_VIEWER_URL` (`gitedit-render://office/index.html`). Output: `index.html`
// (one external module script: the page's CSP is `script-src 'self'`) and `assets/*` (docx-preview, pptx-renderer
// with JSZip and ECharts, each loaded when the first file of its kind is shown).
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Parent origins the viewer accepts a connection from (keep in sync with platform-electron `APP_ORIGIN`). */
export const VIEWER_APP_ORIGINS = ['app://gitedit', 'http://localhost:5318', 'http://127.0.0.1:5318'];

/**
 * @param {{ outDir?: string; appOrigins?: readonly string[]; mode?: string; sourcemap?: boolean; base?: string; target?: string }} [o]
 * @returns {import('vite').InlineConfig}
 */
export function viewerViteConfig(o = {}) {
  return {
    configFile: false,
    root: resolve(here, 'src/viewer'),
    base: o.base ?? './',
    mode: o.mode ?? 'production',
    logLevel: 'warn',
    // `undefined` (dev:web): the page accepts its own origin only (it is served there).
    define: o.appOrigins === undefined ? {} : { __GITEDIT_APP_ORIGINS__: JSON.stringify(o.appOrigins) },
    build: {
      outDir: o.outDir ?? resolve(here, 'dist/viewer'),
      emptyOutDir: true,
      target: o.target ?? 'chrome140',
      sourcemap: o.sourcemap ?? false,
      modulePreload: { polyfill: false },
      chunkSizeWarningLimit: 4000,
      reportCompressedSize: false,
    },
  };
}

export default viewerViteConfig({ appOrigins: VIEWER_APP_ORIGINS });
