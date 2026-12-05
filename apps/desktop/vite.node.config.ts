import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig, type InlineConfig } from 'vite';

/**
 * Library builds for the Node-side bundles (electron-vite does not support Vite 8; IMPLEMENTATION 3.12):
 * - main: ESM `dist/main/index.mjs`
 * - preload: CommonJS `dist/preload/index.cjs` (sandboxed preloads cannot be ESM)
 * - host: ESM `dist/host/index.mjs` (utilityProcess)
 * - mcp: ESM `dist/mcp/index.mjs` (the `--mcp` relay, loaded by main only in that mode; FR-AI-35)
 * Workspace packages (TypeScript source) are bundled; Electron, Node built-ins and native modules stay external.
 * Select the target with `GITEDIT_BUNDLE=main|preload|host`.
 */
const bundle = (process.env['GITEDIT_BUNDLE'] ?? 'main') as 'main' | 'preload' | 'host' | 'mcp';
const external = ['electron', '@parcel/watcher', ...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

export function nodeBundleConfig(name: 'main' | 'preload' | 'host' | 'mcp', mode: string): InlineConfig {
  const cjs = name === 'preload';
  return {
    mode,
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    build: {
      ssr: `src/${name}/index.ts`,
      outDir: `dist/${name}`,
      emptyOutDir: true,
      // The Node inside Electron (44.x ships Node 24), not the one that runs the build.
      target: 'node24',
      sourcemap: true,
      minify: false,
      rolldownOptions: {
        external,
        output: { format: cjs ? 'cjs' : 'es', entryFileNames: cjs ? 'index.cjs' : 'index.mjs', codeSplitting: false },
      },
    },
    ssr: { noExternal: true, target: 'node' },
    // The Copilot SDK's in-process transport (koffi, native FFI) is never used (D-42): a stub keeps it out of the host.
    resolve: { alias: { koffi: fileURLToPath(new URL('./src/host/koffi-stub.ts', import.meta.url)) } },
  };
}

export default defineConfig(({ mode }) => nodeBundleConfig(bundle, mode));
