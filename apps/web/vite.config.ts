import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { precacheList } from './precache';

/** Dev and preview port (5317 is dev:web, 5318 the desktop renderer, 5319 the website). `GITEDIT_WEBAPP_PORT` sets another. */
export const WEBAPP_PORT = Number(process.env['GITEDIT_WEBAPP_PORT'] ?? 5320);

/** The image's nginx config: `vite preview` sends its security headers too ({@link previewLikeNginxPlugin}). */
export const NGINX_CONF_PATH = fileURLToPath(new URL('./nginx.conf', import.meta.url));

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));

/**
 * The security headers nginx.conf sends on every answer (the `add_header ... always;` lines before the first
 * `location`): the CSP with Trusted Types, HSTS and the others. Headers with an nginx variable are left out.
 */
export function nginxSecurityHeaders(conf: string): [name: string, value: string][] {
  const firstLocation = conf.search(/^\s*location\b/m);
  const server = firstLocation < 0 ? conf : conf.slice(0, firstLocation);
  return [...server.matchAll(/^\s*add_header\s+([A-Za-z-]+)\s+"([^"$]*)"\s+always;/gm)].map(([, name, value]) => [name!, value!]);
}

/**
 * `vite preview` serves `dist/` with nginx.conf's security headers, so the Playwright suite (apps/e2e webapp.config.ts)
 * runs the app under the CSP and Trusted Types the image enforces. Vite's SPA fallback answers `/demo` with
 * `index.html`, as nginx does. The dev server sends no CSP: Vite's client injects inline scripts and styles.
 */
function previewLikeNginxPlugin(): Plugin {
  return {
    name: 'gitedit-webapp-preview-like-nginx',
    configurePreviewServer(server) {
      const headers = nginxSecurityHeaders(readFileSync(NGINX_CONF_PATH, 'utf8'));
      server.middlewares.use((request, response, next) => {
        for (const [name, value] of headers) response.setHeader(name, value);
        // nginx.conf: the worker script is always revalidated, so a new deployment is found on the next visit.
        if ((request.url ?? '').split('?')[0] === '/sw.js') response.setHeader('Cache-Control', 'no-cache');
        next();
      });
    },
  };
}

/** Every file below `dir`, as URL paths (`/icons/icon-512.png`). */
function filesBelow(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(`/${relative(dir, full).split('\\').join('/')}`);
    }
  };
  walk(dir);
  return out;
}

/**
 * Builds the service worker (`src/sw.ts`) as `sw.js` at the root (its scope is the whole origin) and writes into it the
 * files to cache at install (`__GITEDIT_PRECACHE__`, see `precache.ts`) and a version (`__GITEDIT_SW_VERSION__`: a hash
 * of the names of every built file and of `index.html`, `public/` and the worker's own code), so every deployment that changes a file changes `sw.js` and
 * browsers install the new worker.
 */
function serviceWorkerPlugin(): Plugin {
  return {
    name: 'gitedit-webapp-service-worker',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const sw = bundle['sw.js'];
      if (!sw || sw.type !== 'chunk') throw new Error('serviceWorkerPlugin: sw.js was not built.');
      const html = bundle['index.html'];
      if (html?.type !== 'asset') throw new Error('serviceWorkerPlugin: index.html is not in the bundle.');
      const entry = /<script type="module"[^>]*\ssrc="\/([^"]+)"/.exec(String(html.source))?.[1];
      if (!entry) throw new Error('serviceWorkerPlugin: index.html loads no module script.');
      const precache = precacheList(bundle as unknown as Parameters<typeof precacheList>[0], entry, filesBelow(PUBLIC_DIR));
      // Content-hashed names: a changed file is a new name. index.html, public/ and the worker keep their names, so their
      // bytes count.
      const hash = createHash('sha256')
        .update(JSON.stringify(Object.keys(bundle).sort()))
        .update(html.source)
        .update(sw.code);
      for (const file of filesBelow(PUBLIC_DIR)) hash.update(file).update(readFileSync(join(PUBLIC_DIR, file)));
      const version = hash.digest('hex').slice(0, 16);
      for (const placeholder of ['__GITEDIT_PRECACHE__', '__GITEDIT_SW_VERSION__'])
        if (!sw.code.includes(placeholder)) throw new Error(`serviceWorkerPlugin: ${placeholder} is missing from sw.js.`);
      sw.code = sw.code.replaceAll('__GITEDIT_PRECACHE__', JSON.stringify(precache)).replaceAll('__GITEDIT_SW_VERSION__', JSON.stringify(version));
    },
  };
}

/** Files the React Compiler (Babel) runs on: only the packages with React components and hooks, and this app's entry. */
const REACT_COMPILER_INCLUDE = [/[\\/]packages[\\/](app|ui)[\\/]src[\\/].*\.tsx?$/, /[\\/]apps[\\/]web[\\/]src[\\/].*\.tsx$/];

export default defineConfig({
  plugins: [react(), babel({ include: REACT_COMPILER_INCLUDE, presets: [reactCompilerPreset()] }), previewLikeNginxPlugin(), serviceWorkerPlugin()],
  // `/demo` and every other path get index.html (src/route.ts), as in nginx.conf and the service worker.
  appType: 'spa',
  server: { port: WEBAPP_PORT, strictPort: true, host: '127.0.0.1' },
  preview: { port: WEBAPP_PORT, strictPort: true, host: '127.0.0.1' },
  worker: { format: 'es' },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2023',
    rolldownOptions: {
      input: { index: 'index.html', sw: 'src/sw.ts' },
      output: { entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js') },
    },
  },
});
