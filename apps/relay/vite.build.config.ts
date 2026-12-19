import { defineConfig } from 'vite';

/**
 * The relay's production build (`pnpm --filter @gitedit/relay build`): one file, `dist/relay.mjs`, with `ws` and
 * `@gitedit/tls/protocol` bundled in, so the Docker image needs Node and nothing else (no node_modules, no install).
 * ws's optional native helpers are left out; the image turns them off (`WS_NO_BUFFER_UTIL`, `WS_NO_UTF_8_VALIDATE`).
 */
export default defineConfig({
  build: {
    ssr: 'src/main.ts',
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      external: ['bufferutil', 'utf-8-validate'],
      output: { entryFileNames: 'relay.mjs', format: 'es' },
    },
  },
  ssr: { noExternal: true, target: 'node' },
});
