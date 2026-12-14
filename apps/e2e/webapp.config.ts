import { readFileSync } from 'node:fs';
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
// The sandbox origin (apps/web-sandbox: Mermaid, the Office viewer, draw.io) on another site than the app's
// (`localhost`, the app is on `127.0.0.1`), as deployed; it accepts only the app's origin.
process.env['GITEDIT_WEBAPP_SANDBOX_PORT'] ??= String(await freePort());
const SANDBOX_PORT = Number(process.env['GITEDIT_WEBAPP_SANDBOX_PORT']);
const SANDBOX_ORIGIN = `http://localhost:${SANDBOX_PORT}`;
const SANDBOX_OUT_DIR = fileURLToPath(new URL('./out/web-sandbox', import.meta.url));
// The local git host and relay the git tests open repositories through (`tests/webapp/git-host.setup.ts`).
process.env['GITEDIT_WEBAPP_GIT_PORT'] ??= String(await freePort());
process.env['GITEDIT_WEBAPP_RELAY_PORT'] ??= String(await freePort());
const RELAY_URL = `ws://127.0.0.1:${process.env['GITEDIT_WEBAPP_RELAY_PORT']}`;
const TEST_CA = readFileSync(fileURLToPath(new URL('../relay/test/fixtures/tls/ca.pem', import.meta.url)), 'utf8');

/**
 * The web app's smoke test (`pnpm e2e:webapp`): builds apps/web into `out/webapp` and serves it with `vite preview`,
 * which sends nginx.conf's security headers (CSP with Trusted Types) and answers every path with the app, as the Docker
 * image does. Every run builds afresh on a free port (`reuseExistingServer: false`); `GITEDIT_WEBAPP_TEST_PORT` sets the
 * port. The sandbox origin is built for the app's origin and served next to it by apps/web-sandbox's `serve.mjs`, which
 * sends that image's headers (`VITE_SANDBOX_ORIGIN`). Chromium only for now; Firefox and WebKit join with the read-only web app (the web plan's phase 1).
 *
 * The build reaches git hosts through a local relay (`VITE_RELAY_URL`) and trusts only apps/relay's test
 * certificate authority (`VITE_GITEDIT_TEST_ONLY_TLS_ROOTS`), so the git tests open repositories from a local HTTPS git
 * host (`valid.test`) as the deployed app opens them from GitHub, and signs in to a fake GitHub on that host
 * (`VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN`). `globalSetup` starts both.
 */
export default defineConfig({
  testDir: 'tests/webapp',
  globalSetup: './tests/webapp/git-host.setup.ts',
  timeout: 60_000,
  fullyParallel: true,
  reporter: [['list']],
  outputDir: 'test-results/webapp',
  use: { browserName: 'chromium', baseURL: `http://127.0.0.1:${PORT}`, trace: 'retain-on-failure', viewport: { width: 1440, height: 1000 } },
  webServer: [
    {
      command: `pnpm --filter @gitedit/web-sandbox exec node build.mjs --out-dir "${SANDBOX_OUT_DIR}" && pnpm --filter @gitedit/web-sandbox exec node serve.mjs --dir "${SANDBOX_OUT_DIR}" --port ${SANDBOX_PORT} --host localhost --app-origins http://127.0.0.1:${PORT}`,
      url: `${SANDBOX_ORIGIN}/healthz`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: { GITEDIT_SANDBOX_APP_ORIGINS: `http://127.0.0.1:${PORT}` },
    },
    {
      command: `pnpm --filter @gitedit/web exec vite build --outDir "${OUT_DIR}" --emptyOutDir && pnpm --filter @gitedit/web exec vite preview --outDir "${OUT_DIR}" --port ${PORT}`,
      url: `http://127.0.0.1:${PORT}`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: {
        VITE_RELAY_URL: RELAY_URL,
        VITE_GITEDIT_TEST_ONLY_TLS_ROOTS: TEST_CA,
        // The sign-in goes to the fake GitHub on the local git host (`git-host.setup.ts`), through the relay.
        VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN: `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}`,
        VITE_SANDBOX_ORIGIN: SANDBOX_ORIGIN,
      },
    },
  ],
});
