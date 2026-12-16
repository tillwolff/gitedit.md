// Builds the web app's sandbox origin (D-60) into dist/, as apps/desktop/scripts/build.mjs builds the same pages for
// gitedit-render:// and gitedit-drawio://:
//
//   dist/mermaid/            the Mermaid sandbox (@gitedit/render sandboxViteConfig)
//   dist/office/             the Word and PowerPoint viewer (@gitedit/preview viewerViteConfig, D-40)
//   dist/drawio/             the pinned draw.io webapp with our entry page (@gitedit/drawio ensureWebapp)
//   dist/sw.js               the service worker that keeps the three working offline (src/sw.ts, `buildServiceWorker`)
//   dist/offline/            the page the web app frames to register it (offline/)
//   dist/sandbox.json        what it was built for (the app origins, draw.io's version); served to nobody (a 404)
//
// draw.io is not under its version, as on desktop: a tab of an older web app (one waiting for "Reload to update")
// keeps working with the deployed one, where a versioned folder would be gone. Its files are revalidated on every use.
//
//   GITEDIT_SANDBOX_APP_ORIGINS=https://web.example pnpm --filter @gitedit/web-sandbox build
//
// The Mermaid sandbox and the viewer accept a connection only from the app origins built into them, so
// GITEDIT_SANDBOX_APP_ORIGINS (comma-separated) names the web app that frames them; `pnpm ship:web` sets the channel's
// web origin, and nginx's frame-ancestors (the image's APP_ORIGINS) must name the same ones. Without it: the local web
// app (`vite preview` and `pnpm dev:webapp` on 127.0.0.1:5320).
import { createHash } from 'node:crypto';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { drawioPin, ensureWebapp } from '@gitedit/drawio/webapp';
import { viewerViteConfig } from '@gitedit/preview/vite.viewer.config';
import { sandboxViteConfig } from '@gitedit/render/vite.sandbox.config';

const here = dirname(fileURLToPath(import.meta.url));

/** The web app's build target (apps/web/vite.config.ts `build.target`). */
export const WEB_TARGET = 'es2023';

/** The web app's origin in `vite preview` and `pnpm dev:webapp` (apps/web/vite.config.ts `WEBAPP_PORT`). */
export const LOCAL_APP_ORIGINS = ['http://127.0.0.1:5320'];

/** The sandbox's paths, relative to its origin: what the web app frames (apps/web/src/sandbox.ts). */
export const SANDBOX_PATHS = {
  mermaid: 'mermaid/index.html',
  office: 'office/index.html',
  drawio: 'drawio/',
};

/** The page the web app frames to register the service worker (apps/web/src/sandbox-offline.ts; a test compares them). */
export const OFFLINE_PAGE = 'offline/index.html';

/** The service worker's sources (their bytes are part of its version). */
export const WORKER_SOURCES = ['src/sw.ts', 'src/sw-plan.ts'];

/** The pages cached when the service worker installs (every file of them); draw.io is cached as it is used. */
export const PRECACHED_PAGES = ['mermaid', 'office'];

/** What a build was made for, next to the pages (`dist/sandbox.json`); `pnpm ship:web` checks it before deploying. */
export const BUILD_INFO = 'sandbox.json';

/**
 * Whether the page in `dir` (`mermaid`, `office`) has exactly `appOrigins` built in (`__GITEDIT_APP_ORIGINS__`): the
 * array of those origins in one of its scripts, in any of the quotes the minifier picks (it writes template literals).
 */
export async function hasBuiltInOrigins(dir, appOrigins) {
  // Plain substrings, no pattern: the minifier writes the whole array in one kind of quote.
  const arrays = ['"', "'", '`'].map((q) => `[${appOrigins.map((origin) => `${q}${origin}${q}`).join(',')}]`);
  const assets = resolve(dir, 'assets');
  for (const name of await readdir(assets)) {
    if (!name.endsWith('.js')) continue;
    const text = await readFile(resolve(assets, name), 'utf8');
    if (arrays.some((array) => text.includes(array))) return true;
  }
  return false;
}

/**
 * `GITEDIT_SANDBOX_APP_ORIGINS` as a list of origins (`https://host[:port]`, no path), or {@link LOCAL_APP_ORIGINS}
 * when it is empty. Throws on anything that is not an http(s) origin, so a typo never builds a sandbox nobody can use.
 */
export function appOriginsFrom(value) {
  const list = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return LOCAL_APP_ORIGINS;
  for (const origin of list) {
    let url;
    try {
      url = new URL(origin);
    } catch {
      throw new Error(`GITEDIT_SANDBOX_APP_ORIGINS: "${origin}" is not an origin.`);
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin)
      throw new Error(`GITEDIT_SANDBOX_APP_ORIGINS: "${origin}" is not an origin (https://host[:port], nothing after it).`);
  }
  return list;
}

/** Builds the three pages into `outDir` (default dist/), accepting only `appOrigins`. */
export async function buildSandbox({ outDir = resolve(here, 'dist'), appOrigins = LOCAL_APP_ORIGINS, mode = 'production', log = console.log } = {}) {
  await rm(outDir, { recursive: true, force: true });
  // For every browser the web app supports (its own target), not only Electron's Chromium.
  await build(sandboxViteConfig({ outDir: resolve(outDir, 'mermaid'), appOrigins, mode, target: WEB_TARGET }));
  log('[web-sandbox] Mermaid sandbox ok');
  await build(viewerViteConfig({ outDir: resolve(outDir, 'office'), appOrigins, mode, target: WEB_TARGET }));
  log('[web-sandbox] Word and PowerPoint viewer ok');
  for (const page of ['mermaid', 'office']) {
    if (!(await hasBuiltInOrigins(resolve(outDir, page), appOrigins))) throw new Error(`[web-sandbox] ${page}: the app origins are not built in.`);
  }
  const drawio = await ensureWebapp({ log });
  const version = drawioPin().version;
  await cp(drawio, resolve(outDir, SANDBOX_PATHS.drawio), { recursive: true, filter: (src) => !src.endsWith('.gitedit-manifest.json') });
  log(`[web-sandbox] draw.io ${version} ok`);
  await cp(resolve(here, 'offline'), resolve(outDir, 'offline'), { recursive: true });
  const sw = await buildServiceWorker(outDir, version);
  log(`[web-sandbox] service worker ok (${sw.precache.length} files cached at install, version ${sw.version})`);
  await writeFile(resolve(outDir, BUILD_INFO), `${JSON.stringify({ appOrigins, drawioVersion: version }, null, 2)}\n`);
  log(`[web-sandbox] built ${outDir} for ${appOrigins.join(', ')}`);
  return { outDir, appOrigins, drawioVersion: version };
}

/** Every file below `dir`, as sorted paths relative to it with `/`. */
async function filesBelow(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(dir, resolve(e.parentPath, e.name)).split(sep).join('/'))
    .sort();
}

/**
 * The precache list and the version of the service worker for the build in `outDir`: every file of
 * {@link PRECACHED_PAGES} as a URL path, and a hash of the paths and bytes of every file of the build (the pages, the
 * offline page, draw.io's version) and of the worker's own sources, so a deployment that changes any of them gets a new
 * worker and a new cache (nothing kept under an older worker's rules stays in use).
 */
export async function serviceWorkerManifest(outDir, drawioVersion) {
  const precache = [];
  const hash = createHash('sha256').update(`drawio ${drawioVersion}\n`);
  for (const source of WORKER_SOURCES) hash.update(`${source}\n`).update(await readFile(resolve(here, source)));
  for (const page of [...PRECACHED_PAGES, 'offline']) {
    for (const file of await filesBelow(resolve(outDir, page))) {
      const path = `/${page}/${file}`;
      if (PRECACHED_PAGES.includes(page)) precache.push(path);
      hash.update(`${path}\n`).update(await readFile(resolve(outDir, page, file)));
    }
  }
  return { precache, version: hash.digest('hex').slice(0, 16) };
}

/** Bundles src/sw.ts into `outDir/sw.js` (one classic script: browsers without module workers run it too). */
export async function buildServiceWorker(outDir, drawioVersion) {
  const manifest = await serviceWorkerManifest(outDir, drawioVersion);
  await build({
    configFile: false,
    logLevel: 'warn',
    define: {
      __GITEDIT_SANDBOX_PRECACHE__: JSON.stringify(manifest.precache),
      __GITEDIT_SANDBOX_SW_VERSION__: JSON.stringify(manifest.version),
    },
    build: {
      outDir,
      emptyOutDir: false,
      target: WEB_TARGET,
      copyPublicDir: false,
      lib: { entry: resolve(here, 'src/sw.ts'), formats: ['iife'], name: 'geSandboxWorker', fileName: () => 'sw.js' },
    },
  });
  return manifest;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const outArg = process.argv.indexOf('--out-dir');
  const outDir = outArg > 0 ? resolve(process.argv[outArg + 1] ?? '') : undefined;
  await buildSandbox({ ...(outDir ? { outDir } : {}), appOrigins: appOriginsFrom(process.env.GITEDIT_SANDBOX_APP_ORIGINS) });
}
