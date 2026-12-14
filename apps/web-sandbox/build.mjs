// Builds the web app's sandbox origin (D-60) into dist/, as apps/desktop/scripts/build.mjs builds the same pages for
// gitedit-render:// and gitedit-drawio://:
//
//   dist/mermaid/            the Mermaid sandbox (@gitedit/render sandboxViteConfig)
//   dist/office/             the Word and PowerPoint viewer (@gitedit/preview viewerViteConfig, D-40)
//   dist/drawio/<version>/   the pinned draw.io webapp with our entry page (@gitedit/drawio ensureWebapp)
//
//   GITEDIT_SANDBOX_APP_ORIGINS=https://web.example pnpm --filter @gitedit/web-sandbox build
//
// The Mermaid sandbox and the viewer accept a connection only from the app origins built into them, so
// GITEDIT_SANDBOX_APP_ORIGINS (comma-separated) names the web app that frames them; `pnpm ship:web` sets the channel's
// web origin, and nginx's frame-ancestors (the image's APP_ORIGINS) must name the same ones. Without it: the local web
// app (`vite preview` and `pnpm dev:webapp` on 127.0.0.1:5320).
import { cp, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { drawioPin, ensureWebapp } from '@gitedit/drawio/webapp';
import { viewerViteConfig } from '@gitedit/preview/vite.viewer.config';
import { sandboxViteConfig } from '@gitedit/render/vite.sandbox.config';

const here = dirname(fileURLToPath(import.meta.url));

/** The web app's origin in `vite preview` and `pnpm dev:webapp` (apps/web/vite.config.ts `WEBAPP_PORT`). */
export const LOCAL_APP_ORIGINS = ['http://127.0.0.1:5320'];

/** The sandbox's paths, relative to its origin: what the web app frames (apps/web/src/sandbox.ts). */
export const SANDBOX_PATHS = {
  mermaid: 'mermaid/index.html',
  office: 'office/index.html',
  drawio: (version) => `drawio/${version}/`,
};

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
  await build(sandboxViteConfig({ outDir: resolve(outDir, 'mermaid'), appOrigins, mode }));
  log('[web-sandbox] Mermaid sandbox ok');
  await build(viewerViteConfig({ outDir: resolve(outDir, 'office'), appOrigins, mode }));
  log('[web-sandbox] Word and PowerPoint viewer ok');
  const drawio = await ensureWebapp({ log });
  const version = drawioPin().version;
  await cp(drawio, resolve(outDir, SANDBOX_PATHS.drawio(version)), { recursive: true, filter: (src) => !src.endsWith('.gitedit-manifest.json') });
  log(`[web-sandbox] draw.io ${version} ok`);
  log(`[web-sandbox] built ${outDir} for ${appOrigins.join(', ')}`);
  return { outDir, appOrigins, drawioVersion: version };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const outArg = process.argv.indexOf('--out-dir');
  const outDir = outArg > 0 ? resolve(process.argv[outArg + 1] ?? '') : undefined;
  await buildSandbox({ ...(outDir ? { outDir } : {}), appOrigins: appOriginsFrom(process.env.GITEDIT_SANDBOX_APP_ORIGINS) });
}
