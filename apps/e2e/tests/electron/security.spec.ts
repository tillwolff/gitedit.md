import { expect, test } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, pageRoute, unexpectedErrors, type Launched } from './support';

/**
 * Security posture of the running app with a repository open (IMPLEMENTATION 3.1, 3.11; NFR-07, NFR-08): the
 * production CSP on the app document, Trusted Types enforced, no Node in the renderer, the bridge exposes only its
 * port request, navigation and new windows are refused, and the Mermaid sandbox frames the app itself creates cannot
 * reach the network or the app origin; neither can the draw.io editor frame (FR-DIO-08).
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('the app document carries the production CSP with Trusted Types', async () => {
  const csp = await l.app.evaluate(async ({ session }) => {
    const r = await session.defaultSession.fetch('app://gitedit/index.html');
    return r.headers.get('content-security-policy') ?? '';
  });
  expect(csp).toMatch(/default-src 'none'|default-src 'self'/);
  expect(csp).toMatch(/require-trusted-types-for 'script'/);
  expect(csp).toMatch(/trusted-types [^;]*gitedit-html/);
  // eval stays off (code that Playwright evaluates is privileged and not subject to it, so the header is checked).
  expect(csp).not.toMatch(/'unsafe-eval'/);
  expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
});

test('renderer: no Node, a minimal bridge, Trusted Types and CSP enforced, no network, no navigation', async () => {
  const { win } = l;
  const r = await win.evaluate(async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    let sink = 'allowed';
    try {
      document.createElement('div').innerHTML = '<img src=x>';
    } catch {
      sink = 'blocked';
    }
    const net = await fetch('https://example.com/').then(
      () => 'reached',
      () => 'blocked',
    );
    const opened = window.open('https://example.com/');
    return {
      require: typeof g['require'],
      process: typeof g['process'],
      module: typeof g['module'],
      bridge: Object.keys((g['gitedit'] as object | undefined) ?? {}).sort(),
      sink,
      net,
      opened: opened === null ? 'refused' : 'opened',
      origin: location.origin,
    };
  });
  expect(r).toEqual({
    require: 'undefined',
    process: 'undefined',
    module: 'undefined',
    bridge: ['bridgeVersion', 'dev', 'getPathForFile', 'platform', 'requestPort', 'versions'],
    sink: 'blocked',
    net: 'blocked',
    opened: 'refused',
    origin: 'app://gitedit',
  });
  // A navigation away from the app is refused; the window stays on the app.
  await win.evaluate(() => {
    location.href = 'https://example.com/';
  });
  await win.waitForTimeout(800);
  expect(win.url().startsWith('app://gitedit/')).toBe(true);
  expect(await l.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
});

test('the Mermaid frames the app renders are sandboxed: own origin, no network, no app origin, no parent access', async () => {
  const { win } = l;
  await go(win, pageRoute('docs/style-guide/examples/diagrams-and-math.md'));
  await expect(win.locator('figure.ge-mermaid--ready').first()).toBeVisible({ timeout: 30_000 });
  const iframe = win.locator('iframe[src^="gitedit-render://mermaid/"]').first();
  await expect(iframe).toHaveCount(1);
  const frame = win.frames().find((f) => f.url().startsWith('gitedit-render://mermaid/'));
  expect(frame).toBeTruthy();
  const inside = await frame!.evaluate(async () => {
    let parentDoc = 'blocked';
    try {
      parentDoc = typeof window.parent.document.title;
    } catch {
      parentDoc = 'blocked';
    }
    return {
      origin: location.origin,
      network: await fetch('https://example.com/').then(
        () => 'reached',
        () => 'blocked',
      ),
      app: await fetch('app://gitedit/index.html').then(
        () => 'reached',
        () => 'blocked',
      ),
      asset: await fetch('gitedit-asset://x/worktree/docs/README.md').then(
        () => 'reached',
        () => 'blocked',
      ),
      parentDoc,
    };
  });
  expect(inside).toEqual({ origin: 'gitedit-render://mermaid', network: 'blocked', app: 'blocked', asset: 'blocked', parentDoc: 'blocked' });
  await l.shot('40-security-diagrams');
  expect(unexpectedErrors(l.errors).filter((e) => !/Content Security Policy|Refused to|net::ERR|Failed to fetch|TrustedHTML|Trusted Type/i.test(e))).toEqual(
    [],
  );
});

test('the draw.io editor frame is sandboxed: own origin, no network, no app origin, no parent access (FR-DIO-08)', async () => {
  const { win } = l;
  await go(win, `${pageRoute('docs/architecture/README.md')}&overlay=diagram&o.path=${encodeURIComponent('docs/architecture/diagrams/overview.drawio.svg')}`);
  const iframe = win.locator('[data-testid=diagram-editor] iframe');
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
  await expect(iframe).toHaveAttribute('src', /^gitedit-drawio:\/\/app\/[\d.]+\/gitedit\.html\?embed=1&proto=json/);
  await expect(win.locator('[data-testid=diagram-editor] .ge-diagram__frame:not(.is-hidden)')).toBeVisible({ timeout: 45_000 });
  const frame = win.frames().find((f) => f.url().startsWith('gitedit-drawio://app/'));
  expect(frame).toBeTruthy();
  const inside = await frame!.evaluate(async () => {
    let parentDoc = 'blocked';
    try {
      parentDoc = typeof window.parent.document.title;
    } catch {
      parentDoc = 'blocked';
    }
    const tryFetch = (url: string) =>
      fetch(url).then(
        () => 'reached',
        () => 'blocked',
      );
    return {
      origin: location.origin,
      network: await tryFetch('https://app.diagrams.net/'),
      fonts: await tryFetch('https://fonts.googleapis.com/css?family=Roboto'),
      app: await tryFetch('app://gitedit/index.html'),
      asset: await tryFetch('gitedit-asset://x/worktree/docs/README.md'),
      own: await tryFetch('js/PreConfig.js'),
      opened: window.open('https://example.com/') === null ? 'blocked' : 'opened',
      exportUrl: String((window as unknown as { EXPORT_URL?: unknown }).EXPORT_URL),
      parentDoc,
    };
  });
  expect(inside).toEqual({
    origin: 'gitedit-drawio://app',
    network: 'blocked',
    fonts: 'blocked',
    app: 'blocked',
    asset: 'blocked',
    own: 'reached',
    opened: 'blocked',
    exportUrl: 'null',
    parentDoc: 'blocked',
  });
  // Close the editor the way a user does (Escape does not close it), so the app quits from a page, not from an open
  // editor whose hidden render instance may still be starting.
  const editor = win.getByTestId('diagram-editor');
  await editor.getByRole('button', { name: 'Close' }).click();
  await expect(editor).toBeHidden();
});
