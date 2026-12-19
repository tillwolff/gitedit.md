import { DEMO_START, expect, START_PAGE, test } from './fixtures';
import { watchProblems } from './problems';

/**
 * The first-load budget at run time (F58; the build checks the sizes, `apps/web/first-load.ts`): a first visit to the
 * start page and to the demo, with the service worker installed, has loaded and cached none of the parts that load on
 * first use only: Harper (and any other WebAssembly), draw.io, MathJax and pdf.js.
 */

const FIRST_USE = /\/assets\/(harper[\w.-]*|mathjax-[\w-]+\.js|pdf(\.worker\.min)?-[\w-]+\.m?js|[\w.-]+\.wasm)$|\/drawio\//;

for (const path of ['/', '/demo']) {
  test(`a first visit to ${path} loads no first-use part, and the service worker caches none`, async ({ page, context }) => {
    const problems = watchProblems(page);
    const requested: string[] = [];
    context.on('request', (request) => requested.push(request.url()));
    await page.goto(path);
    if (path === '/') await expect(page.getByRole('button', { name: /Open repository/ })).toBeVisible(START_PAGE);
    else await expect(page.getByRole('heading', { level: 1, name: 'Deploy to production' })).toBeVisible(DEMO_START);
    // The worker is installed (its precache complete) and controls the page.
    const cached = await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
      const urls: string[] = [];
      for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
      return urls;
    });
    expect(cached.length).toBeGreaterThan(20);
    expect(cached.filter((url) => FIRST_USE.test(url))).toEqual([]);
    expect(requested.filter((url) => FIRST_USE.test(url))).toEqual([]);
    problems.check();
  });
}
