import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/**
 * Dev harness of the editor (not part of the app): `node ../../node_modules/vite/bin/vite.js --config dev/vite.config.ts`
 * from packages/editor, or let Playwright start it (e2e/playwright.config.ts). Port 5328 (EDITOR_DEV_PORT).
 */
const PORT = Number(process.env['EDITOR_DEV_PORT'] ?? 5328);
const repo = fileURLToPath(new URL('../../..', import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  server: { port: PORT, strictPort: true, host: '127.0.0.1', fs: { allow: [repo] } },
  logLevel: 'warn',
});
