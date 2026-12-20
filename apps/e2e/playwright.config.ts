import { defineConfig } from '@playwright/test';

const PORT = Number(process.env['GITEDIT_WEB_PORT'] ?? 5317);
// The desktop app opens its windows off screen and never takes the focus, so the suites run while you work
// (apps/desktop `src/main/test-windows.ts`); `GITEDIT_E2E_SHOW=1` shows them. Every Electron launch passes this environment on.
if (process.env['GITEDIT_E2E_SHOW'] !== '1') process.env['GITEDIT_TEST_HIDDEN_WINDOWS'] = '1';

/**
 * Playwright suites (NFR-13). Projects:
 * - `web`: the shared app in Chromium against dev:web (mock services) on the fixed port 5317.
 * - `electron`: launches the built desktop app (`pnpm --filter @gitedit/desktop build` first; `pnpm e2e` does it): the smoke
 *   and host checks, and the flow suites on fresh `tools/fixture-repo` repositories (screenshots in `out/screens/`).
 * - `live-ai`: the built desktop app against real AI models (`tests/live-ai/`, T14): skipped unless a provider's
 *   `GITEDIT_LIVE_*` variables are set. It runs only when named (`--project=live-ai`): `pnpm e2e`, `pnpm test:all` and
 *   the test workflow name `web` and `electron`, so a key in the environment never makes them call a model (and cost
 *   money). The live AI checks run it (G11), and `installed.spec.ts` against an installed or packaged app
 *   (`GITEDIT_PACKAGED_APP`, T15, T16).
 * The website has its own config and suite: `website.config.ts` (`pnpm e2e:website`, with axe checks).
 * Later: electron-{win,mac,linux} on CI, firefox/webkit for the web shell, axe checks of the app, performance budgets.
 */
export default defineConfig({
  forbidOnly: true,
  testDir: 'tests',
  timeout: 60_000,
  fullyParallel: false,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
  projects: [
    { name: 'web', testDir: 'tests/web', use: { browserName: 'chromium', baseURL: `http://127.0.0.1:${PORT}` } },
    // Each Electron suite runs a whole app (main, host, two workers, a Mermaid sandbox); more than two at once starve
    // each other's renders on a laptop. GITEDIT_E2E_ELECTRON_WORKERS allows more on a larger machine.
    { name: 'electron', testDir: 'tests/electron', workers: Number(process.env['GITEDIT_E2E_ELECTRON_WORKERS'] ?? 2) },
    // Real models answer slowly and cost money: one app at a time.
    { name: 'live-ai', testDir: 'tests/live-ai', workers: 1 },
  ],
  // Not for an installed or packaged app (`installed.spec.ts`), which needs no dev server.
  webServer: process.env['GITEDIT_PACKAGED_APP']
    ? []
    : {
        command: 'pnpm --filter @gitedit/app dev:web',
        url: `http://127.0.0.1:${PORT}`,
        reuseExistingServer: true,
        timeout: 120_000,
      },
});
