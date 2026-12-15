// Vite build of the Mermaid sandbox page (`@gitedit/render/sandbox`), served by the desktop main process on
// `gitedit-render://mermaid/` (IMPLEMENTATION 2.3, 3.11, D-16).
//
//   pnpm --filter @gitedit/render build:sandbox          -> packages/render/dist/sandbox/{index.html,assets/*}
//
// apps/desktop builds it into its own dist folder and serves that folder:
//
//   import { sandboxViteConfig } from '@gitedit/render/vite.sandbox.config';
//   await build(sandboxViteConfig({ outDir: resolve(root, 'dist/render-sandbox') }));   // scripts/build.mjs
//   handleRenderProtocol(ses, { sandboxDir: join(here, '../render-sandbox'), appOrigins });  // src/main/index.ts
//
// and the renderer creates the host with `createMermaidHost({ url: 'gitedit-render://mermaid/index.html' })`.
// Output: `index.html` (one external module script, no inline script: the sandbox CSP is `script-src 'self'`),
// `assets/*.js` (Mermaid and its lazily loaded diagram chunks), `assets/*.woff2` (Geist, so Mermaid measures labels
// with the font the app displays them in).
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Parent origins the sandbox accepts a connection from (keep in sync with platform-electron `APP_ORIGIN`). */
export const SANDBOX_APP_ORIGINS = ['app://gitedit', 'http://localhost:5318', 'http://127.0.0.1:5318'];

/** Entry file inside the output folder. */
export const SANDBOX_ENTRY = 'index.html';

function fontStylesheet() {
  // Geist is a dependency of @gitedit/ui (the app bundles it); reuse the same files for the sandbox.
  for (const from of [resolve(here, '../ui/package.json'), resolve(here, 'package.json')]) {
    try {
      const file = createRequire(from).resolve('@fontsource-variable/geist/index.css');
      if (existsSync(file)) return file;
    } catch {
      /* try the next one */
    }
  }
  return resolve(here, 'src/sandbox/no-font.css');
}

/**
 * @param {{ outDir?: string; appOrigins?: readonly string[]; mode?: string; sourcemap?: boolean; target?: string }} [o]  `target`: default
 *   Electron's Chromium; the web app's sandbox origin builds for every browser it supports (`es2023`).
 * @returns {import('vite').InlineConfig}
 */
export function sandboxViteConfig(o = {}) {
  return {
    configFile: false,
    root: resolve(here, 'src/sandbox'),
    base: './',
    mode: o.mode ?? 'production',
    logLevel: 'warn',
    define: { __GITEDIT_APP_ORIGINS__: JSON.stringify(o.appOrigins ?? SANDBOX_APP_ORIGINS) },
    resolve: { alias: { '@gitedit/sandbox-font': fontStylesheet() } },
    build: {
      outDir: o.outDir ?? resolve(here, 'dist/sandbox'),
      emptyOutDir: true,
      target: o.target ?? 'chrome140',
      sourcemap: o.sourcemap ?? false,
      modulePreload: { polyfill: false },
      chunkSizeWarningLimit: 4000,
      reportCompressedSize: false,
    },
  };
}

export default sandboxViteConfig();
