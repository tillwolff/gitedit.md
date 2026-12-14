import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, type Plugin, type UserConfig } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { precacheList } from './precache';

/** Dev and preview port (5317 is dev:web, 5318 the desktop renderer, 5319 the website). `GITEDIT_WEBAPP_PORT` sets another. */
export const WEBAPP_PORT = Number(process.env['GITEDIT_WEBAPP_PORT'] ?? 5320);

/** `DEFAULT_RELAY_URL` of src/repo/relay-url.ts (which reads `import.meta.env`, so this file keeps its own; a test compares them). */
export const PREVIEW_DEFAULT_RELAY_URL = 'wss://relay.gitedit.md';

/** The image's nginx config: `vite preview` sends its security headers too ({@link previewLikeNginxPlugin}). */
export const NGINX_CONF_PATH = fileURLToPath(new URL('./nginx.conf', import.meta.url));

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));

/**
 * The security headers nginx.conf sends on every answer (the `add_header ... always;` lines before the first
 * `location`): the CSP with Trusted Types, HSTS and the others. `${NAME}` is replaced from `env` as the image does at
 * start (Dockerfile `NGINX_ENVSUBST_FILTER`); headers with an nginx variable are left out.
 */
export function nginxSecurityHeaders(conf: string, env: Readonly<Record<string, string>> = {}): [name: string, value: string][] {
  const firstLocation = conf.search(/^\s*location\b/m);
  const server = (firstLocation < 0 ? conf : conf.slice(0, firstLocation)).replace(/\$\{([A-Z_]+)\}/g, (all, name: string) => env[name] ?? all);
  return [...server.matchAll(/^\s*add_header\s+([A-Za-z-]+)\s+"((?:[^"$]|\$\{[A-Z_]+\})*)"\s+always;/gm)].map(([, name, value]) => [name!, value!]);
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
      // The relay the build was made for, as the image fills it in from its environment (Dockerfile).
      const relayOrigin = new URL(process.env['VITE_RELAY_URL'] || PREVIEW_DEFAULT_RELAY_URL).origin;
      // And the sandbox origin it was built for (src/sandbox.ts), 'none' without one, as the Dockerfile's default.
      const sandboxOrigin = previewSandboxOrigin(process.env['VITE_SANDBOX_ORIGIN']);
      const headers = nginxSecurityHeaders(readFileSync(NGINX_CONF_PATH, 'utf8'), { RELAY_ORIGIN: relayOrigin, SANDBOX_ORIGIN: sandboxOrigin });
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

/**
 * The same as apps/desktop's vite.renderer.config.ts (config files do not import each other). Worker bundles resolve packages with the `browser` condition like the page, but workers have no `document`:
 * packages that ship a DOM build under `browser` and a DOM-free one under `worker` (micromark's
 * `decode-named-character-reference` uses `document.createElement` in its browser build) must use the `worker`
 * entry. This plugin swaps the resolved file for the package's `worker` export when there is one.
 */
function workerExportCondition(): Plugin {
  const cache = new Map<string, Record<string, unknown> | null>();
  const exportsOf = (pkgDir: string) => {
    if (!cache.has(pkgDir)) {
      try {
        cache.set(pkgDir, (JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { exports?: Record<string, unknown> }).exports ?? null);
      } catch {
        cache.set(pkgDir, null);
      }
    }
    return cache.get(pkgDir) ?? null;
  };
  return {
    name: 'gitedit:worker-export-condition',
    enforce: 'pre',
    async resolveId(id, importer, opts) {
      if (!/^(@[\w.-]+\/)?[\w.-]+(\/.*)?$/.test(id) || id.startsWith('@gitedit/')) return null;
      const resolved = await this.resolve(id, importer, { ...opts, skipSelf: true });
      if (!resolved || resolved.external) return resolved;
      const name = id.startsWith('@') ? id.split('/').slice(0, 2).join('/') : id.split('/')[0]!;
      const file = resolved.id.replace(/\\/g, '/');
      const at = file.lastIndexOf(`/node_modules/${name}/`);
      if (at < 0) return resolved;
      const pkgDir = file.slice(0, at + `/node_modules/${name}`.length);
      const exp = exportsOf(pkgDir);
      if (!exp) return resolved;
      const sub = id.slice(name.length);
      const hasSubpaths = Object.keys(exp).some((k) => k.startsWith('.'));
      const entry = hasSubpaths ? exp[sub ? `.${sub}` : '.'] : sub ? undefined : exp;
      const worker = entry && typeof entry === 'object' ? (entry as Record<string, unknown>)['worker'] : undefined;
      return typeof worker === 'string' ? { ...resolved, id: join(dirname(join(pkgDir, 'package.json')), worker) } : resolved;
    },
  };
}

/**
 * The dev server serves worker modules through the page's pipeline, so `worker.plugins` (build only) does not apply
 * there. Packages whose `browser` build needs `document` are pinned to their DOM-free entry for page and workers
 * alike in dev; the DOM-free build is equivalent, just larger.
 */
const DOM_FREE_IN_DEV = ['decode-named-character-reference'];
function domFreeAliases() {
  const require = createRequire(import.meta.url);
  return DOM_FREE_IN_DEV.map((name) => {
    // Resolve from micromark as @gitedit/markdown sees it (micromark is the importer of these packages).
    const markdownDir = fileURLToPath(new URL('../../packages/markdown/', import.meta.url));
    const micromark = realpathSync(join(markdownDir, 'node_modules', 'micromark'));
    // Node's resolution uses the `default` condition, i.e. the DOM-free entry (the same file as `worker`).
    return { find: new RegExp(`^${name}$`), replacement: require.resolve(name, { paths: [micromark] }) };
  });
}

/** Files the React Compiler (Babel) runs on: only the packages with React components and hooks, and this app's entry. */
const REACT_COMPILER_INCLUDE = [/[\\/]packages[\\/](app|ui)[\\/]src[\\/].*\.tsx?$/, /[\\/]apps[\\/]web[\\/]src[\\/].*\.tsx$/];

/** The app's version: the desktop app's (`apps/desktop/package.json`), as both ship from one release (D-29). */
const APP_VERSION = (JSON.parse(readFileSync(fileURLToPath(new URL('../desktop/package.json', import.meta.url)), 'utf8')) as { version: string }).version;

/** Variables only the Playwright suite sets: never in a channel's build (`VITE_CHANNEL`, `pnpm ship:web`), also not from an `.env` file. */
const TEST_ONLY_ENV = ['VITE_GITEDIT_TEST_ONLY_TLS_ROOTS', 'VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN'];

/** Throws when a channel build would carry a test-only variable (a test CA, a fake GitHub that would get the sign-ins). */
export function assertNoTestOnlyEnv(env: Readonly<Record<string, string | undefined>>): void {
  if (!env['VITE_CHANNEL']) return;
  const set = TEST_ONLY_ENV.filter((name) => env[name]);
  if (set.length > 0) throw new Error(`[web] ${set.join(' and ')} must not be set in a ${env['VITE_CHANNEL']} build: unset ${set.length > 1 ? 'them' : 'it'}.`);
  // A deployed build frames its channel's sandbox origin (src/sandbox.ts): without it Mermaid, the Office viewer and
  // draw.io are missing, with anything but an origin the app would silently have none.
  if (previewSandboxOrigin(env['VITE_SANDBOX_ORIGIN']) === "'none'")
    throw new Error(`[web] a ${env['VITE_CHANNEL']} build needs VITE_SANDBOX_ORIGIN, the sandbox origin (https://host, nothing after it).`);
}

/**
 * The frame-src `vite preview` sends for `VITE_SANDBOX_ORIGIN`: the origin when it is one (as src/sandbox.ts takes it),
 * otherwise `'none'` (the Dockerfile's default), so the preview's CSP never names a sandbox the app does not use.
 */
export function previewSandboxOrigin(value: string | undefined): string {
  if (!value || !URL.canParse(value)) return "'none'";
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? value : "'none'";
}

const config = (command: 'build' | 'serve'): UserConfig => ({
  resolve: command === 'serve' ? { alias: domFreeAliases() } : {},
  define: { __GITEDIT_APP_VERSION__: JSON.stringify(APP_VERSION) },
  plugins: [react(), babel({ include: REACT_COMPILER_INCLUDE, presets: [reactCompilerPreset()] }), previewLikeNginxPlugin(), serviceWorkerPlugin()],
  // `/demo` and every other path get index.html (src/route.ts), as in nginx.conf and the service worker.
  appType: 'spa',
  server: { port: WEBAPP_PORT, strictPort: true, host: '127.0.0.1' },
  preview: { port: WEBAPP_PORT, strictPort: true, host: '127.0.0.1' },
  worker: { format: 'es', plugins: () => [workerExportCondition()] },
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

export default defineConfig(({ command, mode }) => {
  if (command === 'build') assertNoTestOnlyEnv(loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), 'VITE_'));
  return config(command);
});
