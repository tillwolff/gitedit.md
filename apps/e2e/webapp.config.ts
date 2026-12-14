import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

type BrowserName = 'chromium' | 'firefox' | 'webkit';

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
// The local git host and relay the git tests open repositories through (`tests/webapp/git-host.setup.ts`).
process.env['GITEDIT_WEBAPP_GIT_PORT'] ??= String(await freePort());
process.env['GITEDIT_WEBAPP_RELAY_PORT'] ??= String(await freePort());
// Two more origins for the app, behind a proxy that can go offline (`tests/webapp/fixtures.ts`, WebKit only); the relay accepts them.
process.env['GITEDIT_WEBAPP_OFFLINE_PORTS'] ??= `${await freePort()},${await freePort()}`;
const RELAY_URL = `ws://127.0.0.1:${process.env['GITEDIT_WEBAPP_RELAY_PORT']}`;
const TEST_CA = readFileSync(fileURLToPath(new URL('../relay/test/fixtures/tls/ca.pem', import.meta.url)), 'utf8');

/**
 * The browsers the suite runs in: Chromium, Firefox and WebKit (Safari's engine), the computer browsers the web app
 * supports (NFR-09, the web plan). `GITEDIT_WEBAPP_BROWSERS=chromium` (a comma-separated list) runs fewer, for a machine
 * without the others (`pnpm --filter @gitedit/e2e exec playwright install chromium firefox webkit` installs all three).
 */
const ALL_BROWSERS: readonly BrowserName[] = ['chromium', 'firefox', 'webkit'];
const BROWSERS = (process.env['GITEDIT_WEBAPP_BROWSERS'] ?? ALL_BROWSERS.join(','))
  .split(',')
  .map((b) => b.trim())
  .filter((b) => b !== '')
  .map((b) => {
    if (!ALL_BROWSERS.includes(b as BrowserName)) throw new Error(`GITEDIT_WEBAPP_BROWSERS: "${b}" is not one of ${ALL_BROWSERS.join(', ')}.`);
    return b as BrowserName;
  });

/**
 * The web app's smoke test (`pnpm e2e:webapp`): builds apps/web into `out/webapp` and serves it with `vite preview`,
 * which sends nginx.conf's security headers (CSP with Trusted Types) and answers every path with the app, as the Docker
 * image does. Every run builds afresh on a free port (`reuseExistingServer: false`); `GITEDIT_WEBAPP_TEST_PORT` sets the
 * port. Every test runs in Chromium, Firefox and WebKit (F58), each a project of its own.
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
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: 'retain-on-failure', viewport: { width: 1440, height: 1000 } },
  // The local folder mode needs Chromium's folder picker (F59); smoke.spec.ts checks that the others do not offer it.
  projects: BROWSERS.map((browserName) => ({
    name: browserName,
    use: { browserName },
    ...(browserName === 'chromium' ? {} : { testIgnore: /local-folder\.spec\.ts$/ }),
  })),
  webServer: {
    command: `pnpm --filter @gitedit/web exec vite build --outDir "${OUT_DIR}" --emptyOutDir && pnpm --filter @gitedit/web exec vite preview --outDir "${OUT_DIR}" --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      VITE_RELAY_URL: RELAY_URL,
      VITE_GITEDIT_TEST_ONLY_TLS_ROOTS: TEST_CA,
      // The sign-in goes to the fake GitHub on the local git host (`git-host.setup.ts`), through the relay.
      VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN: `https://valid.test:${process.env['GITEDIT_WEBAPP_GIT_PORT']}`,
    },
  },
});
