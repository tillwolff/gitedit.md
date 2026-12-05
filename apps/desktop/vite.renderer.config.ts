import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
// Keep in sync with src/shared/constants.ts (DEV_SERVER_PORT); config files avoid extensionless TS imports.
const DEV_SERVER_PORT = 5318;

/**
 * Worker bundles resolve packages with the `browser` condition like the page, but workers have no `document`:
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

/**
 * Files the React Compiler (Babel) runs on: only the packages with React components and hooks. The preset's own code
 * filter matches nearly every TypeScript file, and Babel over the domain packages (markdown, workspace, git, ...) was
 * most of the first-load time of `pnpm dev` and of the production build.
 */
const REACT_COMPILER_INCLUDE = [/[\\/]packages[\\/](app|ui)[\\/](src|dev)[\\/].*\.tsx?$/, /[\\/]apps[\\/]desktop[\\/]src[\\/]renderer[\\/].*\.tsx$/];

/** Renderer bundle (served on app://gitedit/ in production, the Vite dev server in `pnpm dev`). */
export default defineConfig(({ command }) => ({
  root: 'src/renderer',
  base: '/',
  resolve: command === 'serve' ? { alias: domFreeAliases() } : {},
  // Found late by the dev optimizer (lazy imports), which then reloads the page mid-session: pre-bundle up front.
  optimizeDeps: { include: ['@gitedit/app > @gitedit/search > fuzzysort'] },
  plugins: [react(), babel({ include: REACT_COMPILER_INCLUDE, presets: [reactCompilerPreset()] })],
  // Transform the entry graphs while scripts/dev.mjs still builds main/preload/host and Electron boots.
  server: {
    port: DEV_SERVER_PORT,
    strictPort: true,
    host: 'localhost',
    warmup: { clientFiles: ['./main.tsx', './workspace.worker.ts', './markdown.worker.ts', './checks.worker.ts'] },
  },
  worker: { format: 'es', plugins: () => [workerExportCondition()] },
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    target: 'chrome140',
    sourcemap: true,
    // `decode-named-character-reference` is the one micromark-family module the first screen needs (link decoding in
    // @gitedit/markdown's source map helpers). Left to automatic chunking it lands in the shared Markdown parser chunk
    // (micromark, yaml, ~230 KB), which the entry then has to load; its own chunk keeps the parser lazy.
    rolldownOptions: { output: { codeSplitting: { groups: [{ name: 'entities', test: /[\\/]decode-named-character-reference[\\/]/ }] } } },
  },
}));
