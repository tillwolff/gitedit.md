// Builds main, preload and host (Vite library builds), the renderer (Vite app build) and the Mermaid sandbox
// (`@gitedit/render` sandboxViteConfig, served on gitedit-render://mermaid/) into dist/, copies the pinned draw.io
// webapp (fetched and pruned by @gitedit/drawio, served on gitedit-drawio://app/<version>/) and the window icons, and
// builds the Word and PowerPoint viewer (`@gitedit/preview` viewerViteConfig, served on gitedit-render://office/; D-40).
// The built-in English (US) dictionary (D-33) is fetched and verified first (pinned SHA-256, @gitedit/spell), because
// the renderer build bundles packages/spell/vendor/en-US/index.{aff,dic} as static assets of the checks worker.
import { build } from 'vite';
import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Where the build was started (pnpm's INIT_CWD), for a relative GITEDIT_LIBAVOID path.
const startDir = process.env.INIT_CWD ?? process.cwd();
process.chdir(root);
const mode = process.env.NODE_ENV === 'development' ? 'development' : 'production';
const { nodeBundleConfig } = await import('../vite.node.config.ts');
const { sandboxViteConfig } = await import('@gitedit/render/vite.sandbox.config');
const { viewerViteConfig } = await import('@gitedit/preview/vite.viewer.config');
const { unshippedImports } = await import('./bundle-imports.mjs');
const { moduleIdsOf, mitNotice, sourceMapSources, thirdPartyNotices } = await import('../../../scripts/lib/third-party.mjs');

// Every Vite build result, for the third-party notices (THIRD-PARTY-NOTICES.txt below).
const results = [];

for (const name of ['main', 'preload', 'host', 'mcp']) {
  const result = await build({ ...nodeBundleConfig(name, mode), root });
  results.push(result);
  // Only electron and @parcel/watcher are there at run time (electron-builder.yml): everything else is bundled.
  const missing = unshippedImports(result, ['electron', '@parcel/watcher']);
  if (missing.length) throw new Error(`[build] ${name} imports packages the app does not ship: ${missing.join(', ')}`);
  console.log(`[build] ${name} ok`);
}
const { ensureDictionaries, BUNDLED_LANGS } = await import('@gitedit/spell/dictionaries');
await ensureDictionaries({ langs: BUNDLED_LANGS });
console.log(`[build] bundled dictionaries ok (${BUNDLED_LANGS.join(', ')})`);
results.push(await build({ configFile: resolve(root, 'vite.renderer.config.ts'), mode, logLevel: 'warn' }));
console.log('[build] renderer ok');
// Production sandbox: only the packaged app origin may frame it and talk to it.
results.push(await build(sandboxViteConfig({ outDir: resolve(root, 'dist/render-sandbox'), appOrigins: ['app://gitedit'], mode })));
console.log('[build] render sandbox ok');
// The Word and PowerPoint viewer (D-40): framed and spoken to by the packaged app origin only.
results.push(await build(viewerViteConfig({ outDir: resolve(root, 'dist/office-viewer'), appOrigins: ['app://gitedit'], mode })));
console.log('[build] office viewer ok');
const { ensureWebapp, replaceLibavoid, WEBAPP_LICENCE_FILES } = await import('@gitedit/drawio/webapp');
const drawio = await ensureWebapp();
await rm(resolve(root, 'dist/drawio'), { recursive: true, force: true });
await cp(drawio, resolve(root, 'dist/drawio'), { recursive: true, filter: (src) => !src.endsWith('.gitedit-manifest.json') });
console.log('[build] draw.io webapp ok');
// libavoid (LGPL-2.1) inside draw.io: GITEDIT_LIBAVOID=<script> builds the app with the user's own libavoid in place of
// JGraph's build (section 6; the steps are in build/THIRD-PARTY-NOTICES-HEADER.txt). The installed app cannot be
// patched instead: its fuses refuse a changed app.asar.
if (process.env.GITEDIT_LIBAVOID) {
  const own = resolve(startDir, process.env.GITEDIT_LIBAVOID);
  await replaceLibavoid(resolve(root, 'dist/drawio'), await readFile(own, 'utf8'));
  console.log(`[build] libavoid replaced with ${own}`);
}
// Licences of the libraries bundled into dist/host and dist/mcp for the AI features (FR-AI-29, FR-AI-35, D-42): the
// Anthropic SDK, the MCP server SDK and what it bundles, vscode-jsonrpc of the GitHub Copilot SDK (whose own licence,
// missing from its npm package, is kept in build/); and of the file viewers in dist/renderer and
// dist/office-viewer (D-40): pdf.js, mammoth, fflate, docx-preview, pptx-renderer with what it bundles (its
// THIRD_PARTY_NOTICES: the MPL-2.0 mtx-decompressor, ECMA-376 shapes), ECharts (with its NOTICE), zrender and JSZip.
// They ship next to the bundles in dist/licenses.
await writeBundledLicences(
  resolve(root, 'dist/licenses'),
  [
    '@anthropic-ai/sdk',
    '@modelcontextprotocol/server',
    '@modelcontextprotocol/core',
    'zod',
    'vscode-jsonrpc',
    // pptx-renderer before what it brings (echarts, then zrender, jszip): each is found from the packages before it.
    'pdfjs-dist',
    'mammoth',
    'fflate',
    'docx-preview',
    '@aiden0z/pptx-renderer',
    'echarts',
    'zrender',
    'jszip',
  ],
  ['@gitedit/preview', '@github/copilot-sdk'],
);
// What the MCP SDK bundles inside its own files (ajv and friends): their notices, kept in build/.
await copyFile(resolve(root, 'build/THIRD-PARTY-MCP.txt'), resolve(root, 'dist/licenses/THIRD-PARTY-MCP.txt'));
// The GitHub Copilot SDK's MIT licence (its npm package has no licence file). The Copilot and Codex runtimes are not
// shipped: they are downloaded from npm on first sign-in (D-42).
await copyFile(resolve(root, 'build/LICENSE-github-copilot-sdk.txt'), resolve(root, 'dist/licenses/@github__copilot-sdk.txt'));
// GitEdit.md's own licence (AGPL-3.0-only, D-46): every copy of the app carries it.
await copyFile(resolve(root, '../../LICENSE'), resolve(root, 'dist/licenses/LICENSE.txt'));
// draw.io's webapp is packed into app.asar, so its licence texts also go next to the app as plain files
// (resources/licenses/drawio), where THIRD-PARTY-NOTICES.txt points.
for (const rel of WEBAPP_LICENCE_FILES) {
  await mkdir(dirname(resolve(root, 'dist/licenses/drawio', rel)), { recursive: true });
  await copyFile(resolve(root, 'dist/drawio', rel), resolve(root, 'dist/licenses/drawio', rel));
}
// Credits of what is copied into our own files, not packages: the GitHub Copilot icon (MIT).
await copyFile(resolve(root, 'build/ATTRIBUTION.txt'), resolve(root, 'dist/licenses/ATTRIBUTION.txt'));
// Every third-party package in any bundle (the modules of each build result and the sources of every source map, which
// also cover the workers), with its licence files; fonts that CSS brings in are added by hand, and so are Vite and
// Rolldown, whose runtime helpers (the preload helper, the module preload polyfill, Rolldown's runtime) are virtual
// modules with no node_modules path. The build fails on a package with no licence text, so a new dependency cannot
// ship without its notice.
const viteDir = dirname(createRequire(resolve(root, 'package.json')).resolve('vite/package.json'));
const rolldownDir = dirname(createRequire(resolve(viteDir, 'package.json')).resolve('rolldown/package.json'));
const viteLicence = await readFile(resolve(viteDir, 'LICENSE.md'), 'utf8');
// MathJax's font (F26) ships without a licence file; it is Apache-2.0 like MathJax, whose LICENSE has the text.
const mathjaxDir = dirname(createRequire(resolve(root, '../../packages/render/package.json')).resolve('@mathjax/src/package.json'));
const mathjaxLicence = await readFile(resolve(mathjaxDir, 'LICENSE'), 'utf8');
const notices = await thirdPartyNotices([...moduleIdsOf(results), ...(await sourceMapSources(resolve(root, 'dist'), ['drawio'], resolve(root, '../..')))], {
  extra: [...['@fontsource-variable/geist', '@fontsource-variable/geist-mono'].map((name) => fontDir(name)), viteDir, rolldownDir],
  // Only Vite's own licence: the rest of its LICENSE.md is the dev server's dependencies, which the app does not include.
  only: { vite: viteLicence.split(/^# Licenses of bundled dependencies/m)[0].replace(/^# Vite core license\s*/, '') },
  fallback: {
    // MIT packages whose npm package has no licence file: the notice from their package.json and README.
    '@github/copilot-sdk': await readFile(resolve(root, 'build/LICENSE-github-copilot-sdk.txt'), 'utf8'),
    '@headless-tree/core': mitNotice('Copyright (c) Lukas Bach'),
    '@headless-tree/react': mitNotice('Copyright (c) Lukas Bach'),
    // Apache-2.0 (its package.json); the glyphs are based on New Computer Modern (GUST Font License).
    '@mathjax/mathjax-newcm-font': `${await readFile(resolve(root, 'build/NOTICE-mathjax-newcm-font.txt'), 'utf8')}\n${mathjaxLicence}`,
    fastdom: mitNotice('Copyright (c) 2016 Wilson Page'),
    format: mitNotice('Copyright 2010 - 2014 Sami Samhuri'),
    'lazy-val': mitNotice('Copyright (c) Vladimir Krivosheev'),
    standardwebhooks: mitNotice('Copyright (c) Standard Webhooks'),
  },
});
if (notices.missing.length) throw new Error(`[build] bundled packages without a licence text: ${notices.missing.join(', ')}`);
await writeFile(
  resolve(root, 'dist/licenses/THIRD-PARTY-NOTICES.txt'),
  `${await readFile(resolve(root, 'build/THIRD-PARTY-NOTICES-HEADER.txt'), 'utf8')}\n${notices.text}`,
);
// git's licence (GPL-2.0) for the git that ships with the app (resources/git, Q-02; staged by stage-native.mjs): the
// macOS and Linux builds carry no licence text of their own.
await copyFile(resolve(root, 'build/LICENSE-git.txt'), resolve(root, 'dist/licenses/git.txt'));
// Git LFS (MIT) inside it: the archives carry no licence text of its own.
await copyFile(resolve(root, 'build/LICENSE-git-lfs.txt'), resolve(root, 'dist/licenses/git-lfs.txt'));
// The built-in English (US) spelling dictionary (dictionary-en, from SCOWL): MIT AND BSD-style terms.
await copyFile(resolve(root, 'build/LICENSE-dictionary-en.txt'), resolve(root, 'dist/licenses/dictionary-en.txt'));
console.log(`[build] third-party notices ok (${notices.packages.length} packages)`);
console.log('[build] licences ok');
// The window icons (src/main/window-icon.ts): each channel's, and its dark/ twin for a dark Windows taskbar (D-51).
for (const dir of ['', 'dark', 'beta', 'beta/dark']) {
  await mkdir(resolve(root, 'dist/icons', dir), { recursive: true });
  for (const f of ['icon.png', 'icon.ico']) await copyFile(resolve(root, 'build', dir, f), resolve(root, 'dist/icons', dir, f));
}
console.log('[build] icons ok');

/**
 * Copies each package's LICENSE (and NOTICE, third-party notices and the files of a `licenses/` folder) into `dir` as
 * `<name>.txt`. Packages are found from this app, the packages before them and the `via` packages (searched, not
 * credited: their own code is ours).
 */
async function writeBundledLicences(dir, names, via = []) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const from = [resolve(root, 'package.json')];
  for (const name of via) {
    const pkgDir = await packageDir(name, from);
    if (!pkgDir) throw new Error(`[build] ${name} not found`);
    from.push(resolve(pkgDir, 'package.json'));
  }
  for (const name of names) {
    const pkgDir = await packageDir(name, from);
    if (!pkgDir) throw new Error(`[build] licence of ${name} not found`);
    from.push(resolve(pkgDir, 'package.json'));
    const files = (await readdir(pkgDir, { withFileTypes: true }))
      .filter((f) => f.isFile() && /^(licen[cs]e|notice|copying|third[-_]party)/i.test(f.name))
      .map((f) => f.name);
    const bundled = await readdir(resolve(pkgDir, 'licenses'), { withFileTypes: true }).catch(() => []);
    files.push(...bundled.filter((f) => f.isFile()).map((f) => `licenses/${f.name}`));
    if (!files.length) throw new Error(`[build] ${name} has no licence file`);
    const text = (await Promise.all(files.map((f) => readFile(resolve(pkgDir, f), 'utf8')))).join('\n\n');
    await writeFile(resolve(dir, `${name.replace('/', '__')}.txt`), `${name}\n\n${text}`);
  }
}

/** The folder of a font package of @gitedit/ui (its CSS imports them). */
function fontDir(name) {
  return dirname(createRequire(resolve(root, '../../packages/ui/package.json')).resolve(`${name}/package.json`));
}

/** The folder of package `name`, resolved from any of `from` (its entry point, then up to its package.json). */
async function packageDir(name, from) {
  for (const f of from) {
    let entry;
    try {
      entry = createRequire(f).resolve(name);
    } catch {
      continue;
    }
    for (let d = dirname(entry); d !== dirname(d); d = dirname(d)) {
      try {
        const pkg = JSON.parse(await readFile(resolve(d, 'package.json'), 'utf8'));
        if (pkg.name === name) return d;
      } catch {
        // keep going up
      }
    }
  }
  return null;
}
