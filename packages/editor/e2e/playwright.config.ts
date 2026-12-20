import { defineConfig } from './playwright';

const PORT = Number(process.env['EDITOR_DEV_PORT'] ?? 5328);

/**
 * Editor suite against the dev harness (packages/editor/dev, http://127.0.0.1:5328): real typing, input rules,
 * slash menu, tables, node views, mode switches, and the NFR-03 keystroke-to-paint measurement on a 1,000-line page.
 * Run: `pnpm --filter @gitedit/e2e exec playwright test -c ../../packages/editor/e2e/playwright.config.ts`.
 */
export default defineConfig({
  forbidOnly: true,
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 120_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: './test-results',
  use: { browserName: 'chromium', baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1440, height: 1000 } },
  webServer: {
    command: `node ../../node_modules/vite/bin/vite.js --config dev/vite.config.ts`,
    cwd: '..',
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
