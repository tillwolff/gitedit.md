/**
 * @playwright/test is installed in apps/e2e (the Playwright owner); the editor package has no copy. Re-exporting it
 * through the e2e package's node_modules keeps one Playwright instance for the runner and this suite.
 */
export * from '../../../apps/e2e/node_modules/@playwright/test/index.mjs';
