// `pnpm dev`: Vite dev server for the renderer (port 5318), one-off builds of main/preload/host, then Electron.
// Restart the command to pick up changes in main/preload/host; the renderer hot-reloads.
import { build, createServer } from 'vite';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const { nodeBundleConfig } = await import('../vite.node.config.ts');
const { DEV_DRAWIO_DIR_ENV, DEV_SERVER_ENV, DEV_SERVER_ORIGIN } = await import('../src/shared/constants.ts');
// The draw.io webapp (fetched once into packages/drawio/vendor; D-17), served by main on gitedit-drawio://.
const { ensureWebapp } = await import('@gitedit/drawio/webapp');
const drawioDir = await ensureWebapp();
// The built-in English (US) dictionary of the checks worker (D-33; fetched once into packages/spell/vendor).
const { ensureDictionaries, BUNDLED_LANGS } = await import('@gitedit/spell/dictionaries');
await ensureDictionaries({ langs: BUNDLED_LANGS });

const server = await createServer({ configFile: resolve(root, 'vite.renderer.config.ts'), mode: 'development' });
await server.listen();
server.printUrls();
for (const name of ['main', 'preload', 'host', 'mcp']) await build({ ...nodeBundleConfig(name, 'development'), root });
// The Mermaid sandbox for the dev origins (built once; delete dist/render-sandbox-dev to rebuild it).
if (!existsSync(resolve(root, 'dist/render-sandbox-dev/index.html'))) {
  const { sandboxViteConfig, SANDBOX_APP_ORIGINS } = await import('@gitedit/render/vite.sandbox.config');
  await build(sandboxViteConfig({ outDir: resolve(root, 'dist/render-sandbox-dev'), appOrigins: SANDBOX_APP_ORIGINS, mode: 'development' }));
}
// The Word and PowerPoint viewer for the dev origins (D-40; built once; delete dist/office-viewer-dev to rebuild it).
if (!existsSync(resolve(root, 'dist/office-viewer-dev/index.html'))) {
  const { viewerViteConfig, VIEWER_APP_ORIGINS } = await import('@gitedit/preview/vite.viewer.config');
  await build(viewerViteConfig({ outDir: resolve(root, 'dist/office-viewer-dev'), appOrigins: VIEWER_APP_ORIGINS, mode: 'development' }));
}

const electronPath = createRequire(import.meta.url)('electron');
const child = spawn(electronPath, ['.'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, [DEV_SERVER_ENV]: DEV_SERVER_ORIGIN, [DEV_DRAWIO_DIR_ENV]: drawioDir },
});
child.on('exit', async (code) => {
  await server.close();
  process.exit(code ?? 0);
});
