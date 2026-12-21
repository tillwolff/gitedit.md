import { defineConfig } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { domFreeAliases, workerExportCondition } from '../../scripts/lib/vite-worker-exports.mjs';
// Keep in sync with src/shared/constants.ts (DEV_SERVER_PORT); config files avoid extensionless TS imports.
const DEV_SERVER_PORT = 5318;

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
