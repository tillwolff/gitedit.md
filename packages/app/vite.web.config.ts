import { createServer, defineConfig, type ViteDevServer } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import type { Plugin } from 'vite';
import { drawioPin, webappDir } from '@gitedit/drawio/webapp';
import { viewerViteConfig } from '@gitedit/preview/vite.viewer.config';

/**
 * dev:web — the shared app in a plain browser with mock services. Port 5317 by default (Playwright `web` project
 * uses it); set GITEDIT_WEB_PORT to run several dev servers side by side.
 * React Compiler 1.0 is wired the way @vitejs/plugin-react 6 expects (Babel preset through @rolldown/plugin-babel),
 * limited to the packages with React code (the preset's own filter matches nearly every TypeScript file).
 */
export const DEV_WEB_PORT = Number(process.env['GITEDIT_WEB_PORT'] ?? 5317);

/** URL path of the draw.io webapp in dev:web (the mock's `drawioBase`). */
export const DEV_DRAWIO_BASE = `/__drawio/${drawioPin().version}/`;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.xml': 'application/xml',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

/**
 * Serves the fetched draw.io webapp (`pnpm --filter @gitedit/drawio run fetch`) and our entry page at {@link DEV_DRAWIO_BASE}
 * with the sandbox-like CSP (no network). Same origin as the app in dev:web only; the desktop uses its own scheme.
 */
function drawioWebapp(): Plugin {
  const vendor = webappDir();
  const overlay = join(vendor, '..', '..', 'webapp');
  return {
    name: 'gitedit-drawio-webapp',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? '';
        if (!url.startsWith(DEV_DRAWIO_BASE)) return next();
        const rel = normalize(decodeURIComponent(url.slice(DEV_DRAWIO_BASE.length).split('?')[0] ?? ''));
        if (rel.startsWith('..') || rel.split(sep).some((s) => s.startsWith('.'))) return void res.writeHead(403).end();
        const file = [join(overlay, rel), join(vendor, rel)].find((f) => existsSync(f) && statSync(f).isFile());
        if (!file)
          return void res.writeHead(404).end(rel === 'gitedit.html' ? 'The draw.io webapp was not fetched: pnpm --filter @gitedit/drawio run fetch' : '');
        res.writeHead(200, {
          'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'",
        });
        res.end(readFileSync(file));
      });
    },
  };
}

/** URL path of the Word and PowerPoint viewer page in dev:web (the mock's `officeViewerUrl`, D-40). */
export const DEV_OFFICE_BASE = '/__office/';

/**
 * Serves the Word and PowerPoint viewer page (`@gitedit/preview` `src/viewer/`, D-40) at {@link DEV_OFFICE_BASE} from
 * a second Vite dev server in middleware mode. Same origin as the app in dev:web only (the page then accepts its own
 * origin); the desktop serves the built page on its own sandbox origin with a CSP without network.
 */
function officeViewer(): Plugin {
  let viewer: ViteDevServer | null = null;
  return {
    name: 'gitedit-office-viewer',
    async configureServer(server) {
      const config = viewerViteConfig({ mode: 'development', base: DEV_OFFICE_BASE });
      // the viewer's WebSocket on the app's own server (Vite routes upgrades by base path, so /__office/ and / do not
      // clash): in middleware mode Vite would otherwise use its fixed default port 24678, shared with every other
      // dev:web on the machine, and the page then logs "WebSocket closed without opened." (`ws: false` only turns the
      // server off; the injected client still connects to 24678)
      const ws = server.httpServer ? { server: server.httpServer } : false;
      viewer = await createServer({ ...config, server: { middlewareMode: true, hmr: false, ws }, appType: 'mpa' });
      server.middlewares.use((req, res, next) => {
        if (!(req.url ?? '').startsWith(DEV_OFFICE_BASE) || !viewer) return next();
        viewer.middlewares(req, res, next);
      });
      server.httpServer?.once('close', () => void viewer?.close());
    },
  };
}

export default defineConfig({
  root: 'dev',
  plugins: [
    drawioWebapp(),
    officeViewer(),
    react(),
    babel({ include: [/[\\/]packages[\\/](app|ui)[\\/](src|dev)[\\/].*\.tsx?$/], presets: [reactCompilerPreset()] }),
  ],
  server: {
    port: DEV_WEB_PORT,
    strictPort: true,
    host: '127.0.0.1',
    // The PDF view is its own lazy chunk (with pdf.js): compiled at start instead of on the first PDF opened, which took
    // seconds on a slow machine (the File screen e2e tests).
    warmup: { clientFiles: ['../src/files/PdfView.tsx'] },
  },
  preview: { port: DEV_WEB_PORT, strictPort: true, host: '127.0.0.1' },
  worker: { format: 'es' },
  build: { outDir: '../dist-web', emptyOutDir: true, target: 'es2023' },
});
