import { expect, test, type Page } from '@playwright/test';

/**
 * The editors stay responsive on a slow disk (dev:web, mock services; D-36 slow-disk audit, NFR-02, NFR-05): every edit
 * is written to the working tree shortly after it is made, and `?write-latency=<ms>` makes each of those writes take
 * that long, as on an old disk or one another program keeps busy. Nothing on the input path may wait for a write:
 * - typing 60 characters quickly into a large page, in Edit and in Source, shows each one at once, about as fast as
 *   with a fast disk, while the slow write has not landed; the file then gets exactly the typed text;
 * - Read right after typing shows the typed text at once, never the page without it, and Edit again has it once;
 * - Mod+S while typing does not hold the keyboard, and its write takes the text as it was at Mod+S;
 * - change marks above and below the caret do not slow typing down;
 * - nothing animates while the user types on the slow disk ("Saving…" stands still): while anything animates, the
 *   browser draws every frame and shows each keystroke a frame later (about 8 ms here).
 *
 * Input delay is what the browser measures (Event Timing API, PerformanceEventTiming): from the key event to the next
 * frame after its handlers, per keystroke. Every bound compares with a baseline measured in the same test, with a
 * generous factor, so a loaded machine does not make the suite flaky. The page is about 70 KB: on larger pages the
 * mock services' own work on the main thread (they parse the whole page per write and render previews where the
 * desktop app uses workers) would dominate what is measured. Owner: editor team with the session area.
 */

const LARGE = 'docs/guides/deploy.md';
const OTHER = 'docs/guides/testing.md';
const CARET_LINE = 'The caret starts at the end of this line.';
const SECTIONS = 320;
/** How long each write of an open page takes on the slow disk. */
const SLOW_MS = 4000;
const TYPED = ' The quick brown fox jumps over the lazy dog, 0123456789 ok.';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

test.use({ viewport: { width: 1440, height: 1024 }, trace: 'off' });
test.setTimeout(180_000);

/**
 * About 70 KB of Markdown in {@link SECTIONS} sections, with the caret line after the first one (in view in Source,
 * which draws only the lines in view, and in the first part Read shows) or in the middle.
 */
function largePage(caret: 'top' | 'middle'): string {
  const out = ['# Deploy to production', ''];
  for (let i = 1; i <= SECTIONS; i++) {
    if (i === (caret === 'top' ? 2 : SECTIONS / 2 + 1)) out.push(CARET_LINE, '');
    out.push(
      `## Section ${i}`,
      '',
      `Paragraph ${i} explains one step of the rollout in plain words, with a [link](testing.md) and some **bold** text so the page is not trivial to render.`,
      '',
      `- First item of list ${i}`,
      `- Second item of list ${i}`,
      '',
    );
  }
  return out.join('\n');
}

type Mode = 'edit' | 'source';

/**
 * Opens dev:web with the large page (written by "another program" before it is opened, so it starts without change
 * marks) in `mode`. `writeLatency`: how long each write takes; `writeDelay`: how long after the last change a write
 * starts (`600000`: none during the test); `caret`: where the caret line is. Returns the page's text on the mock disk.
 */
async function openLarge(
  page: Page,
  mode: Mode,
  o: { readonly writeLatency: number; readonly writeDelay?: number; readonly caret?: 'top' | 'middle' },
): Promise<string> {
  const delay = o.writeDelay ? `&write-delay=${o.writeDelay}` : '';
  await page.goto(`/?latency=0&repo=1&write-latency=${o.writeLatency}${delay}#/page?path=${encodeURIComponent(OTHER)}&mode=read`);
  await page.waitForFunction(() => !!window.__gitedit);
  const text = largePage(o.caret ?? 'top');
  await page.evaluate(([p, t]) => window.__gitedit.services.mock.simulateExternalChange(p!, t!), [LARGE, text] as const);
  await page.evaluate((h) => (location.hash = h), `#/page?path=${encodeURIComponent(LARGE)}&mode=${mode}`);
  await caretLine(page, mode).waitFor({ timeout: 60_000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  return text;
}

const caretLine = (page: Page, mode: Mode) =>
  mode === 'edit' ? page.locator('.ge-ed-prose p', { hasText: CARET_LINE }) : page.locator('.cm-line', { hasText: CARET_LINE });
const editorRoot = (page: Page, mode: Mode) => (mode === 'edit' ? page.locator('.ge-ed-prose') : page.locator('.cm-content').first());

/** Puts the caret at the end of the caret line (after the click's selection settled, see page-edit.spec.ts). */
async function caretAtEnd(page: Page, mode: Mode): Promise<void> {
  await caretLine(page, mode).click();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
  await page.keyboard.press('End');
}

/** The page's text on the mock disk. */
const disk = (page: Page) => page.evaluate((p) => window.__gitedit.services.mock.pageText(p)!, LARGE);

/** The animations running on the page (CSS animation names), but the blink of the Source caret. */
const animating = (page: Page) =>
  page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => a.playState === 'running' && !(a.effect as KeyframeEffect | null)?.target?.closest('.cm-cursorLayer'))
      .map((a) => (a as CSSAnimation).animationName || 'animation'),
  );

/**
 * Types `text` like a fast typist (a key every 20 ms plus the time each key takes) and returns the input delay of
 * every keystroke in ms: the longest Event Timing duration of its interaction (keydown, input, keyup); a keystroke
 * the browser did not report took less than 16 ms (the API's smallest threshold) and counts as 8. `settle` first
 * lets earlier work (an outline or preview render after a pause) finish.
 */
async function typeMeasured(page: Page, text: string, o: { readonly settle?: boolean } = {}): Promise<number[]> {
  if (o.settle !== false) await page.waitForTimeout(1500);
  await page.evaluate(() => {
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
  await page.keyboard.type(text, { delay: 20 });
  // Event Timing entries are delivered after the frame that follows each event.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 100)))));
  const delays = await page.evaluate(() => {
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

/** `text` with `typed` inserted at the end of the caret line. */
const withTyped = (text: string, typed: string) => text.replace(CARET_LINE, `${CARET_LINE}${typed}`);

for (const mode of ['edit', 'source'] as const) {
  test(`${mode === 'edit' ? 'Edit' : 'Source'}: on a slow disk every keystroke shows at once, as fast as on a fast disk, and the file gets exactly the typed text`, async ({
    page,
  }) => {
    // Baseline: the same page and typing with writes that take no time.
    await openLarge(page, mode, { writeLatency: 0 });
    await caretAtEnd(page, mode);
    const fast = await typeMeasured(page, TYPED);
    await expect(editorRoot(page, mode)).toContainText(`${CARET_LINE}${TYPED}`);

    // Every write takes 4 s.
    const before = await openLarge(page, mode, { writeLatency: SLOW_MS });
    await caretAtEnd(page, mode);
    const slow = await typeMeasured(page, TYPED);
    // The text is complete in the editor the moment typing ends, while the write of the last keys has not landed.
    expect(await editorRoot(page, mode).textContent()).toContain(`${CARET_LINE}${TYPED}`);
    expect(await disk(page)).not.toContain(`${CARET_LINE}${TYPED}`);
    test.info().annotations.push({ type: 'input delay', description: `fast disk: ${summary(fast)}; slow disk: ${summary(slow)}` });
    expect(percentile(slow, 50), `slow disk ${summary(slow)} vs fast disk ${summary(fast)}`).toBeLessThanOrEqual(percentile(fast, 50) * 2 + 16);
    expect(percentile(slow, 95), `slow disk ${summary(slow)} vs fast disk ${summary(fast)}`).toBeLessThanOrEqual(percentile(fast, 95) * 2 + 50);

    // The status bar says so while the disk is behind, and the file ends up with exactly the typed text, once.
    const status = page.locator('footer').last();
    await expect(status.getByTestId('save-saving')).toBeVisible({ timeout: 10_000 });
    // "Saving…" shows while the user goes on typing: nothing on screen animates (a spinner did, a frame per key).
    expect(await animating(page)).toEqual([]);
    await expect.poll(() => disk(page), { timeout: 3 * SLOW_MS + 5000 }).toBe(withTyped(before, TYPED));
    await expect(status.getByText('Saved to working tree')).toBeVisible({ timeout: 10_000 });
    await expect(status.getByTestId('save-saving')).toHaveCount(0);
  });
}

test('Read right after typing shows the typed text at once, never the page without it; Edit again has it once', async ({ page }) => {
  const before = await openLarge(page, 'edit', { writeLatency: SLOW_MS });
  await caretAtEnd(page, 'edit');
  const typed = ' Read me at once.';
  await page.keyboard.type(typed);
  // From now on, any Read article that shows the page's text without the typed words is the file from before them.
  await page.evaluate(
    ([line, words]) => {
      const w = window as unknown as { geStaleRead: boolean };
      w.geStaleRead = false;
      const check = () => {
        const article = document.querySelector('.ge-read__article');
        const text = article?.textContent ?? '';
        if (text.includes(line!) && !text.includes(words!)) w.geStaleRead = true;
      };
      new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
    },
    [CARET_LINE, typed.trim()] as const,
  );
  const viewMode = page.getByRole('group', { name: 'View mode' });
  await viewMode.getByRole('button', { name: 'Read' }).click();
  const article = page.locator('.ge-read__article');
  // At once: well before the 4 s write lands.
  await expect(article).toContainText(`${CARET_LINE}${typed}`, { timeout: 1500 });
  expect(await disk(page)).not.toContain(typed);
  await expect.poll(() => disk(page), { timeout: 2 * SLOW_MS + 5000 }).toBe(withTyped(before, typed));
  // Nothing jumped when the write landed.
  await expect(article).toContainText(`${CARET_LINE}${typed}`);
  expect(await page.evaluate(() => (window as unknown as { geStaleRead: boolean }).geStaleRead)).toBe(false);

  await viewMode.getByRole('button', { name: 'Edit' }).click();
  await expect(caretLine(page, 'edit')).toHaveText(`${CARET_LINE}${typed}`);
  expect(await page.evaluate((p) => window.__gitedit.services.pages.markdown(p), LARGE)).toBe(withTyped(before, typed));
});

test('Mod+S while typing does not hold the keyboard: typing goes on at once and the write takes the text as it was at Mod+S', async ({ page }) => {
  // Only Mod+S writes here (`write-delay`), so what each write took is known exactly.
  const before = await openLarge(page, 'edit', { writeLatency: 3000, writeDelay: 600_000 });
  await caretAtEnd(page, 'edit');
  const first = ' Written by Mod+S.';
  const rest = ' Typed while it is written, the quick brown fox jumps over the dog.';
  const beforeSave = await typeMeasured(page, first);
  await page.keyboard.press(`${mod}+s`);
  // Straight on, with no pause: the keys must not wait for the 3 s write.
  const afterSave = await typeMeasured(page, rest, { settle: false });
  expect(await editorRoot(page, 'edit').textContent()).toContain(`${CARET_LINE}${first}${rest}`);
  test.info().annotations.push({ type: 'input delay', description: `before Mod+S: ${summary(beforeSave)}; after: ${summary(afterSave)}` });
  expect(percentile(afterSave, 50), `after Mod+S ${summary(afterSave)} vs before ${summary(beforeSave)}`).toBeLessThanOrEqual(
    percentile(beforeSave, 50) * 2 + 16,
  );
  expect(percentile(afterSave, 95), `after Mod+S ${summary(afterSave)} vs before ${summary(beforeSave)}`).toBeLessThanOrEqual(
    percentile(beforeSave, 95) * 2 + 50,
  );
  // The write has the text as it was at Mod+S, not what was typed while it ran; a second Mod+S writes the rest.
  await expect.poll(() => disk(page), { timeout: 10_000 }).toBe(withTyped(before, first));
  await page.keyboard.press(`${mod}+s`);
  await expect.poll(() => disk(page), { timeout: 10_000 }).toBe(withTyped(before, `${first}${rest}`));
});

test('change marks above and below the caret do not slow typing down', async ({ page }) => {
  // No write during the test (`write-delay`): the mock services rebuild their page tree on the main thread for each
  // write, which would add noise that the desktop app (a worker does it there) does not have.
  await openLarge(page, 'edit', { writeLatency: SLOW_MS, writeDelay: 600_000, caret: 'middle' });
  await caretAtEnd(page, 'edit');
  const without = await typeMeasured(page, TYPED);
  await expect(page.locator('.ge-ed-changed')).toHaveCount(0);

  // Another program rewrites every other section's paragraph on disk, above and below the caret: one mark for each
  // (the typed text, not written yet, stays).
  const changed = (await disk(page)).replace(/Paragraph (\d+) explains/g, (m, n: string) => (Number(n) % 2 === 0 ? `Paragraph ${n} describes` : m));
  await page.evaluate(([p, t]) => window.__gitedit.services.mock.simulateExternalChange(p!, t!), [LARGE, changed] as const);
  await expect(page.locator('.ge-ed-changed')).toHaveCount(SECTIONS / 2, { timeout: 15_000 });
  await caretAtEnd(page, 'edit');
  const marked = await typeMeasured(page, TYPED);
  await expect(caretLine(page, 'edit')).toHaveText(`${CARET_LINE}${TYPED}${TYPED}`);
  // The slow disk has not taken the typed text (no write during the test): "Saving…" shows, and stands still.
  await expect(page.locator('footer').last().getByTestId('save-saving')).toBeVisible();
  expect(await animating(page)).toEqual([]);
  // The bars stay on their paragraphs.
  await expect(page.locator('.ge-ed-changed')).toHaveCount(SECTIONS / 2);
  test.info().annotations.push({ type: 'input delay', description: `no marks: ${summary(without)}; ${SECTIONS / 2} marks: ${summary(marked)}` });
  expect(percentile(marked, 50), `with marks ${summary(marked)} vs without ${summary(without)}`).toBeLessThanOrEqual(percentile(without, 50) * 2 + 16);
  expect(percentile(marked, 95), `with marks ${summary(marked)} vs without ${summary(without)}`).toBeLessThanOrEqual(percentile(without, 95) * 2 + 32);
});
