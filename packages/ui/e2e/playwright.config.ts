import { defineConfig } from './playwright';

const PORT = Number(process.env['GITEDIT_WEB_PORT'] ?? 5317);

/**
 * Visual smoke test of the UI kit gallery (`#/gallery`) against dev:web (http://127.0.0.1:5317).
 * Run: `pnpm --filter @gitedit/ui e2e` (starts dev:web or reuses a running one).
 * Screenshots of every section, light and dark, are written to packages/ui/e2e/screenshots/ for review against
 * the boards (not compared against baselines: pixel output differs per OS).
 */
export default defineConfig({
  forbidOnly: true,
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 120_000,
  fullyParallel: false,
  reporter: [['list']],
  outputDir: './test-results',
  use: { browserName: 'chromium', baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1440, height: 1000 } },
  webServer: {
    command: 'pnpm --filter @gitedit/app dev:web',
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
