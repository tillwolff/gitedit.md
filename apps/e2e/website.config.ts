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
 * `GITEDIT_WEBSITE_PORT`, else a free port, so runs from several checkouts on one machine never meet (the server is
 * never reused). Written back to the environment, which the workers inherit, so they load this config with the same port.
 */
process.env['GITEDIT_WEBSITE_PORT'] ??= String(await freePort());
const PORT = Number(process.env['GITEDIT_WEBSITE_PORT']);
const OUT_DIR = fileURLToPath(new URL('./out/website', import.meta.url));

/**
 * A bucket manifest like the live site's (D-26, D-31): Windows published in two versions, macOS and Linux not yet. The
 * smoke test checks the versions, the "Coming soon" items and the release notes' download links against it.
 */
export const WEBSITE_DOWNLOADS = {
  versions: {
    '0.1.0': { windows: { version: '0.1.0', size: 120_000_000 } },
    '0.2.0': { windows: { version: '0.2.0', size: 125_000_000 } },
  },
};

/**
 * The website's smoke test and accessibility check (T20, NFR-11): `pnpm e2e:website`. Builds the site (apps/website)
 * with {@link WEBSITE_DOWNLOADS} into `out/website` and serves it with `vite preview`, which sends nginx.conf's
 * security headers (CSP with Trusted Types) and answers unknown paths with the 404 page, as the Docker image does.
 * Every run builds afresh on a free port (`reuseExistingServer: false`); `GITEDIT_WEBSITE_PORT` sets the port.
 */
export default defineConfig({
  forbidOnly: true,
  testDir: 'tests/website',
  timeout: 60_000,
  fullyParallel: true,
  reporter: [['list']],
  outputDir: 'test-results/website',
  use: { browserName: 'chromium', baseURL: `http://127.0.0.1:${PORT}`, trace: 'retain-on-failure' },
  webServer: {
    command: `pnpm --filter @gitedit/website exec vite build --outDir "${OUT_DIR}" --emptyOutDir && pnpm --filter @gitedit/website exec vite preview --outDir "${OUT_DIR}" --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
    // Set here, so an apps/website/.env.local (read by Vite, git-ignored) cannot change what the tests expect.
    env: {
      VITE_DOWNLOAD_BASE_URL: '/download/',
      VITE_WEB_APP_URL: '',
      VITE_WEB_DEMO_URL: '',
      VITE_DOWNLOADS: JSON.stringify(WEBSITE_DOWNLOADS),
      VITE_BETA_DOWNLOADS: JSON.stringify({ versions: {} }),
    },
  },
});
