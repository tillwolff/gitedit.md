import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

/** Not 5319 (`pnpm dev:website`), so a running dev server is never mistaken for the built site. */
const PORT = Number(process.env['GITEDIT_WEBSITE_PORT'] ?? 5329);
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
 * Every run builds afresh (`reuseExistingServer: false`); `GITEDIT_WEBSITE_PORT` picks another port than 5329.
 */
export default defineConfig({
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
      VITE_DOWNLOADS: JSON.stringify(WEBSITE_DOWNLOADS),
      VITE_BETA_DOWNLOADS: JSON.stringify({ versions: {} }),
    },
  },
});
