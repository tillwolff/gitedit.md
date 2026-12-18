import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { _electron as electron, expect, type ElectronApplication, type FrameLocator, type Page } from '@playwright/test';

/**
 * Shared setup for the Electron flow suites (NFR-13): the built desktop app (`apps/desktop/dist`) on a fresh
 * `tools/fixture-repo` repository, with its own user-data folder and an isolated git config, at the design size
 * 1440 × 1024. The native folder dialog is replaced in main (a dialog cannot be scripted), so "Open folder…" runs
 * the real flow from there on.
 */
const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '../../../..');
export const appDir = resolve(repoRoot, 'apps/desktop');
const electronPath = createRequire(resolve(appDir, 'package.json'))('electron') as unknown as string;
/** Screenshots for comparing with the design specs (`out/` is git-ignored). Override with GITEDIT_E2E_SHOTS. */
export const shotDir = process.env['GITEDIT_E2E_SHOTS'] ?? resolve(here, '../../out/screens');

export const built = () => existsSync(resolve(appDir, 'dist/main/index.mjs'));
export const NOT_BUILT = 'Build the desktop app first: pnpm --filter @gitedit/desktop build';

export type FixtureState = 'changes' | 'clean' | 'merge-ready' | 'merging';

/** The parts of tools/fixture-repo's manifest.json the suites read. */
export interface Manifest {
  readonly layout: { readonly repo: string; readonly remote: string; readonly remoteUrl: string };
  readonly merge: { readonly mergeBase: string; readonly fromSha: string; readonly commitsToMerge: number };
  readonly commits: readonly { readonly sha: string; readonly designSha?: string }[];
}

export interface Launched {
  readonly app: ElectronApplication;
  readonly win: Page;
  readonly repo: string;
  readonly tmp: string;
  readonly manifest: Manifest;
  /** Console errors and uncaught page errors seen so far. */
  readonly errors: string[];
  /** git in the fixture clone (C locale, isolated config). */
  git(...args: string[]): string;
  /** git in any folder with the same environment. */
  gitIn(cwd: string, ...args: string[]): string;
  readonly env: NodeJS.ProcessEnv;
  /** Saves `<shotDir>/<name>.png` of the window. */
  shot(name: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Creates the fixture (`state`), launches the built app on a fresh profile and stubs the folder dialog with the clone.
 * `env`: more environment for the app (and its relaunches), e.g. the slow-disk hook `GITEDIT_TEST_FS_DELAY_MS`
 * (apps/desktop/README.md).
 */
export async function launch(
  state: FixtureState,
  o: { readonly removeConfig?: boolean; readonly env?: Readonly<Record<string, string>> } = {},
): Promise<Launched> {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'gef-')));
  const gitconfig = join(tmp, 'gitconfig');
  await writeFile(gitconfig, '[user]\n\tname = E2E\n\temail = e2e@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GITEDIT_DEV_SERVER_URL: '',
    ...o.env,
  };
  // The fixture generator runs git in this process.
  process.env['GIT_CONFIG_GLOBAL'] = gitconfig;
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  const fixture = (await import(pathToFileURL(resolve(repoRoot, 'tools/fixture-repo/create.mjs')).href)) as {
    createFixture(dest: string, o: object): Promise<Manifest>;
  };
  const manifest = await fixture.createFixture(join(tmp, 'fx'), { quiet: true, force: true, state });
  const repo = manifest.layout.repo;
  // The tests' git only looks: like GitEdit's own reads it takes no optional lock. A `git status` polled while the app
  // puts set-aside work back otherwise holds index.lock as git's `stash apply` unstages it, which leaves the work staged.
  const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...env, GIT_OPTIONAL_LOCKS: '0', LANGUAGE: 'C', LC_ALL: 'C' } });
  if (o.removeConfig) {
    gitIn(repo, 'rm', '-q', '-r', '--cached', '.gitedit');
    rmSync(join(repo, '.gitedit'), { recursive: true, force: true });
    gitIn(repo, '-c', 'core.hooksPath=.nohooks', 'commit', '-q', '-m', 'e2e: start without a GitEdit config');
  }
  return startApp({ tmp, repo, manifest, env, gitIn });
}

/**
 * Quits the app of `l` (as Cmd/Ctrl+Q does: `app.quit()`) and starts it again on the same profile (user-data folder)
 * and repository, e.g. to check that nothing was lost (NFR-05, D-36). `l` must not be used afterwards; close the
 * returned one.
 */
export async function relaunch(l: Launched): Promise<Launched> {
  await l.app.close().catch(() => {}); // already gone when its last window was closed
  return startApp({ tmp: l.tmp, repo: l.repo, manifest: l.manifest, env: l.env, gitIn: l.gitIn });
}

async function startApp(base: {
  readonly tmp: string;
  readonly repo: string;
  readonly manifest: Manifest;
  readonly env: NodeJS.ProcessEnv;
  readonly gitIn: Launched['gitIn'];
}): Promise<Launched> {
  const { tmp, repo, manifest, env, gitIn } = base;
  const app = await electron.launch({ executablePath: electronPath, args: [appDir, `--user-data-dir=${join(tmp, 'ud')}`], env: env as Record<string, string> });
  const win = await app.firstWindow();
  const errors: string[] = [];
  win.on('console', (m) => {
    // A resource that failed names only its status; the URL says which one.
    if (m.type() === 'error') errors.push(m.location().url && m.text().startsWith('Failed to load resource') ? `${m.text()} (${m.location().url})` : m.text());
  });
  win.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await win.setViewportSize({ width: 1440, height: 1024 });
  await expect(win.locator('html')).toHaveAttribute('data-boot', 'ok', { timeout: 30_000 });
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as typeof dialog.showOpenDialog;
  }, repo);
  mkdirSync(shotDir, { recursive: true });
  return {
    app,
    win,
    repo,
    tmp,
    manifest,
    errors,
    env,
    git: (...args) => gitIn(repo, ...args),
    gitIn,
    shot: async (name) => {
      // Let hover hints and transitions settle so the picture shows the screen, not a tooltip.
      await win.mouse.move(1439, 1023);
      await win.waitForTimeout(250);
      await win.screenshot({ path: join(shotDir, `${name}.png`) });
    },
    close: async () => {
      await app.close().catch(() => {});
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}

/** Welcome → "Open folder…" (stubbed dialog) → waits until the page tree (or Setup, `expectSetup`) is shown. */
export async function openFolder(l: Launched, o: { readonly expectSetup?: boolean } = {}): Promise<void> {
  const { win } = l;
  await expect(win.getByTestId('screen-welcome')).toBeVisible({ timeout: 30_000 });
  await win.getByRole('button', { name: /Open folder/ }).click();
  if (o.expectSetup) await expect(win.getByTestId('screen-setup')).toBeVisible({ timeout: 30_000 });
  else await expect(win.getByRole('tree')).toBeVisible({ timeout: 30_000 });
}

/** Goes to a route the way a link does (hash router). */
export async function go(win: Page, hash: string): Promise<void> {
  await win.evaluate((h) => (location.hash = h), hash);
}

/** Route of a page in a mode. */
export const pageRoute = (path: string, mode: 'read' | 'edit' | 'source' = 'read') => `#/page?path=${encodeURIComponent(path)}&mode=${mode}`;

/** The status bar (last footer of the shell). */
export const statusBar = (win: Page) => win.locator('footer').last();

/** Text of the toasts on screen. */
export const toasts = (win: Page) => win.locator('[role=status], [role=alert]').allInnerTexts();

/** The title of the frame with the keyboard (`Diagram editor`, or `Diagram renderer` for the hidden render instance). */
export const focusedFrame = (win: Page) => win.evaluate(() => document.activeElement?.getAttribute('title') ?? null);

/**
 * Clicks the draw.io canvas (an empty spot near its top left corner, or the shape at `at`) and makes sure the editor has the keyboard: what a
 * keyboard shortcut on the canvas needs first. The test windows never have the OS focus, and such a click into the
 * editor's frame (its own process) leaves the app page's body focused in most runs: draw.io's `graph.container.focus()`
 * on mouse down does not take the keyboard back while the container already is its frame's focused element, so the
 * shortcuts that follow went nowhere. Then the frame gets the keyboard the way the app gives it when the editor opens
 * (`DrawioClient.focus`). The frame's own `document.hasFocus()` says where the keys go; the app page's `activeElement`
 * can name the frame for a moment while they still go to the page.
 *
 * The hidden render instance (`Diagram renderer`, its own frame and renderer process) starts as the editor opens a
 * `.drawio.svg` / `.drawio.png`. Every key and mouse event Playwright sends gives page focus to all renderer processes
 * again, and one that started after the keyboard was last given (it was never told which frame has it) then moves the
 * keyboard to the app's main frame (Chromium's `FocusController`): the shortcuts that followed went to the app page and
 * were lost, the editor still saying it had the keyboard. Under CPU load the render instance often started only after
 * the click. So the click waits for that frame first, and the editor gets the keyboard by a focus change, which Chromium
 * tells every renderer process (keys typed on a real keyboard do not hand out page focus again).
 */
export async function clickCanvas(win: Page, canvas: FrameLocator, at?: { readonly x: number; readonly y: number }): Promise<void> {
  const hasKeyboard = () => canvas.locator('body').evaluate(() => document.hasFocus());
  const renderer = win.locator('iframe[title="Diagram renderer"]');
  if (await renderer.count()) {
    // Its draw.io page is there (`gitedit.html`, not the frame's first `about:blank`): its renderer process runs.
    await expect(renderer.contentFrame().locator('body.geEditor')).toBeAttached({ timeout: 30_000 });
    // The keyboard goes to the app page first, so that the editor gets it below by a focus change.
    await win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
  // `at` (page coordinates) clicks a shape there, which selects it; else an empty spot near the top left corner.
  if (at) await win.mouse.click(at.x, at.y);
  else await canvas.locator('.geDiagramContainer').click({ position: { x: 20, y: 20 } });
  const clicked = await expect
    .poll(hasKeyboard, { timeout: 500 })
    .toBe(true)
    .then(
      () => true,
      () => false,
    );
  if (!clicked)
    await win.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>('iframe[title="Diagram editor"]');
      // A focus change even when the page still names the frame (`focus()` on the focused element does nothing).
      if (frame && document.activeElement === frame) frame.blur();
      frame?.focus();
      frame?.contentWindow?.focus();
    });
  await expect.poll(hasKeyboard, { message: 'the diagram editor has the keyboard' }).toBe(true);
}

/** Polls `fn` until it returns without throwing (git state on disk after an async UI action). */
export async function eventually<T>(fn: () => T | Promise<T>, timeout = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (Date.now() - t0 > timeout) throw err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/**
 * The id the desktop host files a repository's app data under (`repoIdFor` in `apps/desktop/src/host/host-api.ts`):
 * the resolved root with `/`, lower-cased on case-insensitive hosts (Windows, macOS), hashed.
 */
export function repoIdFor(root: string): string {
  const norm = resolve(root).replace(/\\/g, '/');
  const key = process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
  return createHash('sha256').update(key).digest('hex').slice(0, 20);
}

/** Console errors that are not the app's fault (none known yet); everything else fails the suite. */
export function unexpectedErrors(errors: readonly string[]): string[] {
  return errors.filter((e) => !/Electron Security Warning/.test(e));
}
