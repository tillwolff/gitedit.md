import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

/** A port no server listens on now, from the OS. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  await new Promise((done) => server.close(done));
  return port;
}

/**
 * `GITEDIT_WEBAPP_TEST_PORT`, else a free port, so runs from several checkouts on one machine never meet (the server is
 * never reused). Written back to the environment, which the workers inherit, so they load this config with the same port.
 */
process.env['GITEDIT_WEBAPP_TEST_PORT'] ??= String(await freePort());
const PORT = Number(process.env['GITEDIT_WEBAPP_TEST_PORT']);
const OUT_DIR = fileURLToPath(new URL('./out/webapp', import.meta.url));

/**
 * The web app's smoke test (`pnpm e2e:webapp`): builds apps/web into `out/webapp` and serves it with `vite preview`,
 * which sends nginx.conf's security headers (CSP with Trusted Types) and answers every path with the app, as the Docker
 * image does. Every run builds afresh on a free port (`reuseExistingServer: false`); `GITEDIT_WEBAPP_TEST_PORT` sets the
 * port. Chromium only for now; Firefox and WebKit join with the read-only web app (the web plan's phase 1).
 */
export default defineConfig({
  testDir: 'tests/webapp',
  timeout: 60_000,
  fullyParallel: true,
  reporter: [['list']],
  outputDir: 'test-results/webapp',
  use: { browserName: 'chromium', baseURL: `http://127.0.0.1:${PORT}`, trace: 'retain-on-failure', viewport: { width: 1440, height: 1000 } },
  webServer: {
    command: `pnpm --filter @gitedit/web exec vite build --outDir "${OUT_DIR}" --emptyOutDir && pnpm --filter @gitedit/web exec vite preview --outDir "${OUT_DIR}" --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
