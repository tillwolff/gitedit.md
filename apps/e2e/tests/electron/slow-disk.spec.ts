import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Frame, type FrameLocator, type Page } from '@playwright/test';
import { NOT_BUILT, built, clickCanvas, eventually, go, launch, openFolder, pageRoute, relaunch, statusBar, unexpectedErrors, type Launched } from './support';

/**
 * The editors on a slow disk, in the built app (`--state clean`; D-36 slow-disk audit, NFR-02, NFR-05). The host's
 * slow-disk hook (`GITEDIT_TEST_FS_DELAY_MS`, apps/desktop/README.md) makes every file write take that much longer, as
 * on an old disk or one another program keeps busy:
 * - typing into a large page while every write takes 1.5 s shows every keystroke at once, about as fast as with a fast
 *   disk (a baseline launched in the same test); the status bar says "Saving…" while the disk is behind; the file gets
 *   exactly the typed text, and the user's own writes are never marked "Changed outside GitEdit.md";
 * - a write that takes longer than 5 s is still recognized as GitEdit.md's own;
 * - Read right after typing shows the typed text at once, never the page without it;
 * - closing the window right after typing writes everything first (NFR-05), also when one write takes 4 s; quitting with
 *   "Close anyway" while a write runs hides the window at once and the write still lands;
 * - the diagram editor stays responsive while it writes: changes go on during a write, Close returns at once and the
 *   file is written afterwards.
 *
 * Input delay is what the browser measures (Event Timing API): from the key event to the next frame after its handlers.
 */
test.setTimeout(240_000);

const DELAY_ENV = 'GITEDIT_TEST_FS_DELAY_MS';
const LARGE = 'docs/guides/large-runbook.md';
const CARET_LINE = 'The caret starts at the end of this line.';
const SECTIONS = 640;
const TYPED = ' The quick brown fox jumps over the lazy dog, 0123456789 ok.';
const DEPLOY = 'docs/guides/deploy.md';
const STEP = 'Run the smoke tests against staging.';
const DIAGRAM_PAGE = 'docs/architecture/README.md';
const DIAGRAM = 'docs/architecture/diagrams/overview.drawio.svg';

/** About 140 KB of Markdown, with the caret line after the first section. */
function largePage(): string {
  const out = ['# Large runbook', ''];
  for (let i = 1; i <= SECTIONS; i++) {
    if (i === 2) out.push(CARET_LINE, '');
    out.push(
      `## Step ${i}`,
      '',
      `Paragraph ${i} explains one step of the rollout in plain words, with a [link](deploy.md) and some **bold** text so the page is not trivial to render.`,
      '',
      `- First item of list ${i}`,
      `- Second item of list ${i}`,
      '',
    );
  }
  return out.join('\n');
}

let l: Launched | null = null;

test.beforeEach(() => {
  test.skip(!built(), NOT_BUILT);
});

test.afterEach(async () => {
  await l?.close();
  l = null;
});

/** Launches the app with every file write taking `delayMs` longer (0: a fast disk). */
const start = (delayMs: number) => launch('clean', delayMs ? { env: { [DELAY_ENV]: String(delayMs) } } : {});

/** Commits the large page into the fixture (before the folder is opened) and returns its text. */
function addLargePage(launched: Launched): string {
  const text = largePage();
  writeFileSync(join(launched.repo, LARGE), text);
  launched.git('add', LARGE);
  launched.git('-c', 'core.hooksPath=.nohooks', 'commit', '-q', '-m', 'e2e: a large page');
  return text;
}

const file = (path = LARGE) => readFileSync(join(l!.repo, path), 'utf8');
const caretLine = (win: Page) => win.locator('.ProseMirror p', { hasText: CARET_LINE });

/** Opens the large page in Edit and puts the caret at the end of the caret line. */
async function editLarge(win: Page): Promise<void> {
  await go(win, pageRoute(LARGE, 'edit'));
  await expect(caretLine(win)).toBeVisible({ timeout: 30_000 });
  await caretLine(win).click();
  // ProseMirror applies the click's selection a moment after mouseup (see page-edit.spec.ts).
  await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
  await win.keyboard.press('End');
}

/**
 * Types `text` like a fast typist and returns every keystroke's input delay in ms: the longest Event Timing duration
 * of its interaction; a keystroke the browser did not report took less than 16 ms (the API's threshold) and counts as 8.
 */
async function typeMeasured(win: Page, text: string): Promise<number[]> {
  await win.evaluate(() => {
    const w = window as unknown as { geInputDelays?: { readonly byInteraction: Map<number, number>; readonly observer: PerformanceObserver } };
    w.geInputDelays?.observer.disconnect();
    const byInteraction = new Map<number, number>();
    const observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as PerformanceEventTiming[])
        if (e.interactionId) byInteraction.set(e.interactionId, Math.max(byInteraction.get(e.interactionId) ?? 0, e.duration));
    });
    observer.observe({ type: 'event', durationThreshold: 16 } as PerformanceObserverInit);
    w.geInputDelays = { byInteraction, observer };
  });
  await win.keyboard.type(text, { delay: 20 });
  await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 100)))));
  const delays = await win.evaluate(() => {
    const w = window as unknown as { geInputDelays: { readonly byInteraction: Map<number, number>; readonly observer: PerformanceObserver } };
    w.geInputDelays.observer.disconnect();
    return [...w.geInputDelays.byInteraction.values()];
  });
  while (delays.length < text.length) delays.push(8);
  return delays;
}

function percentile(xs: readonly number[], p: number): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

const summary = (xs: readonly number[]) => `p50 ${percentile(xs, 50)} ms, p95 ${percentile(xs, 95)} ms, max ${Math.max(...xs)} ms`;

/** Main's message boxes are replaced: each one is recorded, and `answer` picks the button (`null`: it stays open until main closes it). */
async function stubMessageBoxes(launched: Launched, answer: Readonly<Record<string, number | null>>): Promise<void> {
  await launched.app.evaluate(({ dialog }, answers) => {
    const g = globalThis as unknown as { geBoxes: { message: string; at: number }[] };
    g.geBoxes = [];
    dialog.showMessageBox = ((...args: unknown[]) => {
      const o = args.find((a) => typeof a === 'object' && a !== null && 'message' in a) as { message: string; signal?: AbortSignal };
      g.geBoxes.push({ message: o.message, at: Date.now() });
      const pick = answers[o.message];
      if (typeof pick === 'number') return Promise.resolve({ response: pick, checkboxChecked: false });
      return new Promise((resolve) => o.signal?.addEventListener('abort', () => resolve({ response: 0, checkboxChecked: false })));
    }) as typeof dialog.showMessageBox;
  }, answer);
}

const boxes = (launched: Launched) =>
  launched.app.evaluate(() => (globalThis as unknown as { geBoxes: { message: string; at: number }[] }).geBoxes.map((b) => ({ ...b })));

test('typing into a large page while every write takes 1.5 s: each keystroke shows at once, the file gets exactly the typed text, nothing is marked as changed outside', async () => {
  // Baseline: the same page and typing on a fast disk.
  l = await start(0);
  addLargePage(l);
  await openFolder(l);
  await editLarge(l.win);
  const fast = await typeMeasured(l.win, TYPED);
  await expect(caretLine(l.win)).toHaveText(`${CARET_LINE}${TYPED}`);
  await l.close();

  l = await start(1500);
  const before = addLargePage(l);
  await openFolder(l);
  const { win } = l;
  await editLarge(win);
  const slow = await typeMeasured(win, TYPED);
  // Complete in the editor the moment typing ends, while the write of the last keys has not landed.
  expect(await caretLine(win).textContent()).toBe(`${CARET_LINE}${TYPED}`);
  expect(file()).not.toContain(`${CARET_LINE}${TYPED}`);
  test.info().annotations.push({ type: 'input delay', description: `fast disk: ${summary(fast)}; slow disk: ${summary(slow)}` });
  expect(percentile(slow, 50), `slow disk ${summary(slow)} vs fast disk ${summary(fast)}`).toBeLessThanOrEqual(percentile(fast, 50) * 2 + 16);
  expect(percentile(slow, 95), `slow disk ${summary(slow)} vs fast disk ${summary(fast)}`).toBeLessThanOrEqual(percentile(fast, 95) * 2 + 50);

  // The status bar says so while the disk is behind; then the file has exactly the typed text, once.
  await expect(statusBar(win).getByTestId('save-saving')).toBeVisible({ timeout: 10_000 });
  await eventually(() => expect(file()).toBe(before.replace(CARET_LINE, `${CARET_LINE}${TYPED}`)), 20_000);
  await expect(statusBar(win).getByText('Saved to working tree')).toBeVisible({ timeout: 10_000 });
  // The user's own slow writes are no change on disk, also once their echo would have expired (5 s).
  await win.waitForTimeout(6000);
  await expect(win.locator('.ProseMirror .ge-ed-changed.is-external')).toHaveCount(0);
  await expect(caretLine(win)).toHaveText(`${CARET_LINE}${TYPED}`);
  expect(file()).toBe(before.replace(CARET_LINE, `${CARET_LINE}${TYPED}`));
  expect(l.git('status', '--porcelain')).toBe(` M ${LARGE}\n`);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('a write that takes longer than 5 s is still recognized as our own while the user types on: no mark, nothing lost or doubled', async () => {
  l = await start(6000);
  const before = addLargePage(l);
  await openFolder(l);
  const { win } = l;
  await editLarge(win);
  await win.keyboard.type(' First part.');
  // The write of the first part starts 0.5 s after the last key and takes 6 s; type on meanwhile.
  await eventually(() => expect(statusBar(win).getByTestId('save-saving')).toBeVisible(), 5000);
  await win.keyboard.type(' Second part.');
  await expect(caretLine(win)).toHaveText(`${CARET_LINE} First part. Second part.`);
  await eventually(() => expect(file()).toBe(before.replace(CARET_LINE, `${CARET_LINE} First part. Second part.`)), 30_000);
  // Past the echo's 5 s after the last write landed.
  await win.waitForTimeout(6000);
  await expect(win.locator('.ProseMirror .ge-ed-changed.is-external')).toHaveCount(0);
  await expect(caretLine(win)).toHaveText(`${CARET_LINE} First part. Second part.`);
  await expect(statusBar(win).getByText('Saved to working tree')).toBeVisible();
  expect(file()).toBe(before.replace(CARET_LINE, `${CARET_LINE} First part. Second part.`));
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('Read right after typing shows the typed text at once, never the page without it, while the write still runs', async () => {
  l = await start(3000);
  const before = addLargePage(l);
  await openFolder(l);
  const { win } = l;
  await editLarge(win);
  const typed = ' Read me at once.';
  await win.keyboard.type(typed);
  // From now on, a Read article with the caret line but without the typed words is the file from before them.
  await win.evaluate(
    ([line, words]) => {
      const w = window as unknown as { geStaleRead: boolean };
      w.geStaleRead = false;
      new MutationObserver(() => {
        const text = document.querySelector('.ge-read__article')?.textContent ?? '';
        if (text.includes(line!) && !text.includes(words!)) w.geStaleRead = true;
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    },
    [CARET_LINE, typed.trim()] as const,
  );
  const viewMode = win.getByRole('group', { name: 'View mode' });
  await viewMode.getByRole('button', { name: 'Read' }).click();
  const article = win.locator('.ge-read__article');
  await expect(article).toContainText(`${CARET_LINE}${typed}`, { timeout: 2000 });
  // The 3 s write has not landed yet.
  expect(file()).not.toContain(typed);
  await eventually(() => expect(file()).toBe(before.replace(CARET_LINE, `${CARET_LINE}${typed}`)), 15_000);
  await expect(article).toContainText(`${CARET_LINE}${typed}`);
  expect(await win.evaluate(() => (window as unknown as { geStaleRead: boolean }).geStaleRead)).toBe(false);
  await viewMode.getByRole('button', { name: 'Edit' }).click();
  await expect(caretLine(win)).toHaveText(`${CARET_LINE}${typed}`);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

/** Types into the deploy page in Edit (WYSIWYG), as flows-recovery.spec.ts does. */
async function typeIntoDeploy(win: Page, text: string): Promise<void> {
  await go(win, pageRoute(DEPLOY, 'edit'));
  const pm = win.locator('.ProseMirror');
  await expect(pm).toBeVisible({ timeout: 20_000 });
  await pm.locator('li', { hasText: STEP }).locator('p').first().click();
  await win.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
  await win.keyboard.press('End');
  await win.keyboard.type(text);
  await expect(pm).toContainText(text.trim());
}

test('closing the window right after typing writes the edit first, also when the write takes 4 s (NFR-05)', async () => {
  l = await start(4000);
  await openFolder(l);
  await stubMessageBoxes(l, { 'Saving your changes…': null });
  await typeIntoDeploy(l.win, ' Written before closing.');
  const closed = l.app.waitForEvent('close');
  await l.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await closed;
  expect(file(DEPLOY)).toContain(`${STEP} Written before closing.`);
  // The next start opens the page with the edit and asks nothing.
  l = await relaunch(l);
  await openFolder(l);
  await go(l.win, pageRoute(DEPLOY, 'edit'));
  await expect(l.win.locator('.ProseMirror')).toContainText('Written before closing.', { timeout: 20_000 });
  await expect(l.win.getByTestId('recovery-dialog')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('quitting while an 8 s write runs: "Saving your changes…", then Close anyway hides the window at once and the write still lands', async () => {
  l = await start(8000);
  await openFolder(l);
  const launched = l;
  await stubMessageBoxes(launched, { 'Saving your changes…': 1 });
  await typeIntoDeploy(launched.win, ' Written while quitting.');
  // The write starts 0.5 s after the last key.
  await expect(statusBar(launched.win).getByTestId('save-saving')).toBeVisible({ timeout: 5000 });
  const closed = launched.app.waitForEvent('close');
  const quitAt = Date.now();
  await launched.app.evaluate(({ app }) => app.quit());
  // After 5 s main asks; "Close anyway" lets the window go, and it disappears while the host finishes the write.
  const hiddenAt = await eventually(async () => {
    const visible = await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()));
    expect(visible).toBe(false);
    return Date.now();
  }, 15_000);
  const asked = await boxes(launched);
  test.info().annotations.push({
    type: 'quit',
    description: `box after ${asked[0] ? asked[0].at - quitAt : '-'} ms, window hidden after ${hiddenAt - quitAt} ms`,
  });
  expect(asked.map((b) => b.message)).toEqual(['Saving your changes…']);
  expect(hiddenAt - asked[0]!.at, 'hidden after Close anyway').toBeLessThan(1500);
  await closed;
  expect(file(DEPLOY)).toContain(`${STEP} Written while quitting.`);
});

const editor = (win: Page) => win.getByTestId('diagram-editor');
const canvas = (win: Page): FrameLocator => editor(win).frameLocator('iframe');
const cells = (svg: string) => (svg.match(/&lt;mxCell /g) ?? []).length;

/** Selects everything on the canvas and duplicates it (a deterministic edit). */
async function duplicateAll(win: Page): Promise<void> {
  await clickCanvas(win, canvas(win));
  await win.keyboard.press('Control+A');
  await win.keyboard.press('Control+D');
}

/** The draw.io editor's own frame (`gitedit-drawio://app/…`). */
function editorFrame(win: Page): Frame {
  const frame = win.frames().find((f) => f.url().startsWith('gitedit-drawio://app/'));
  if (!frame) throw new Error('No draw.io editor frame');
  return frame;
}

test('the diagram editor stays responsive while it writes: changes go on during a write, Close returns at once, the file is written after', async () => {
  l = await start(1500);
  await openFolder(l);
  const { win } = l;
  const original = cells(file(DIAGRAM));
  await go(win, `${pageRoute(DIAGRAM_PAGE, 'edit')}&overlay=diagram&o.path=${encodeURIComponent(DIAGRAM)}`);
  await expect(editor(win)).toBeVisible({ timeout: 20_000 });
  await expect(editor(win).locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 45_000 });
  await expect(canvas(win).locator('.geDiagramContainer')).toBeVisible({ timeout: 20_000 });

  // The longest the editor frame's event loop stalls from here on (a write must not run in it).
  const frame = editorFrame(win);
  await frame.evaluate(() => {
    const w = window as unknown as { geMaxGap: number };
    w.geMaxGap = 0;
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      w.geMaxGap = Math.max(w.geMaxGap, now - last);
      last = now;
    }, 10);
  });

  await duplicateAll(win);
  // The first write runs (1 s after the change, then 1.5 s on the disk): change again meanwhile.
  await expect(editor(win).getByTestId('diagram-writing')).toBeVisible({ timeout: 10_000 });
  const t0 = Date.now();
  await duplicateAll(win);
  expect(Date.now() - t0, 'a change during a write').toBeLessThan(1500);
  await win.waitForTimeout(200);
  // Read before Close: a hidden frame's timers are throttled.
  const maxGap = await frame.evaluate(() => (window as unknown as { geMaxGap: number }).geMaxGap);
  test.info().annotations.push({ type: 'draw.io frame', description: `longest stall while writing: ${Math.round(maxGap)} ms` });
  expect(maxGap, 'longest stall of the draw.io frame while it writes').toBeLessThan(1000);
  const atClose = cells(file(DIAGRAM));
  const closeAt = Date.now();
  await editor(win).getByRole('button', { name: 'Close' }).click();
  await expect(editor(win)).toBeHidden({ timeout: 2000 });
  // Close did not wait for the disk: the second change is not in the file yet.
  expect(Date.now() - closeAt, 'Close').toBeLessThan(1500);
  expect(cells(file(DIAGRAM))).toBeLessThan(2 * (2 * original - 2) - 2);
  expect(atClose).toBeLessThanOrEqual(2 * original - 2);
  // Both changes land, once each: every cell but the two roots duplicated twice.
  await eventually(() => expect(cells(file(DIAGRAM))).toBe(2 * (2 * original - 2) - 2), 20_000);
  await expect(win.getByText(/is not saved/)).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
