import { expect, test, type Page } from '@playwright/test';

/**
 * Settings > Appearance "Text size" (`fontScale`, 90/100/110/125 %; Settings board: "Makes page text in Read and Edit
 * larger or smaller. Menus and panels keep their size."). Read and the Source preview zoom the rendered article; Edit
 * and Source scale the editor's font sizes (`--ge-ed-text-scale`), because ProseMirror and CodeMirror map pointer and
 * caret positions themselves. Checked in Chromium with real layout: sizes, unchanged chrome, clicks and drags landing
 * on the right character, and the problem card under its problem (F8 and hover), at 125 % and 90 %.
 * Owner: app shell + editor (packages/app/src/shell/Appearance.tsx, screens/page/edit/edit.css, packages/editor styles).
 */

const PAGE = 'docs/guides/deploy.md';

test.use({ viewport: { width: 1440, height: 1000 } });

async function open(page: Page, mode: 'read' | 'edit' | 'source', fontScale: number, o: { problems?: boolean } = {}): Promise<void> {
  await page.goto(`/?latency=0&repo=1${o.problems ? '&problems=1' : ''}`);
  await page.waitForFunction(() => !!window.__gitedit);
  await page.evaluate((s) => window.__gitedit.services.settings.update({ fontScale: s }), fontScale);
  await page.evaluate(([path, m]) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=${m}`), [PAGE, mode] as const);
  if (mode === 'read') await page.getByRole('heading', { level: 1, name: 'Deploy to production' }).waitFor();
  if (mode === 'edit') await page.locator('.ge-ed-prose h1').waitFor();
  if (mode === 'source') await page.getByRole('textbox', { name: 'Markdown source' }).waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

const fontSize = (page: Page, selector: string) => page.evaluate((s) => getComputedStyle(document.querySelector(s)!).fontSize, selector);

/** Font sizes of the chrome around the page: they never change with the text size. */
const chrome = (page: Page) =>
  page.evaluate(() => {
    const size = (s: string) => {
      const el = document.querySelector(s);
      return el ? getComputedStyle(el).fontSize : null;
    };
    return { tree: size('[role="treeitem"]'), status: size('.ge-statusbar'), header: size('[aria-label="Breadcrumb"], .ge-pageheader') };
  });

/** The middle of character `index` of the first text node under `root` that contains `needle`. */
async function charPoint(page: Page, root: string, needle: string, index: number): Promise<{ x: number; y: number }> {
  return page.evaluate(
    ([r, n, i]) => {
      const walker = document.createTreeWalker(document.querySelector(r)!, NodeFilter.SHOW_TEXT);
      let node: Text | null = null;
      while ((node = walker.nextNode() as Text | null)) if (node.data.includes(n)) break;
      if (!node) throw new Error(`no text "${n}"`);
      const at = node.data.indexOf(n) + i;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width * 0.3, y: rect.top + rect.height / 2 };
    },
    [root, needle, index] as const,
  );
}

/** Clicks character `index` of `needle` and returns the text from the caret to the end of that text node's line. */
async function clickAt(page: Page, root: string, needle: string, index: number): Promise<string> {
  const p = await charPoint(page, root, needle, index);
  await page.mouse.click(p.x, p.y);
  return page.evaluate(() => {
    const s = getSelection()!;
    return (s.focusNode?.textContent ?? '').slice(s.focusOffset, s.focusOffset + 12);
  });
}

/** Drags from the start of `needle` to its end and returns the selected text. */
async function dragOver(page: Page, root: string, needle: string): Promise<string> {
  const a = await charPoint(page, root, needle, 0);
  const b = await charPoint(page, root, needle, needle.length - 1);
  await page.mouse.move(a.x - 1, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x + 3, b.y, { steps: 8 });
  await page.mouse.up();
  return page.evaluate(() => getSelection()!.toString());
}

const card = (page: Page) => page.getByRole('dialog', { name: 'Problem' });

/**
 * The open card sits right under the problem's first line, left-aligned with it (or pulled in to fit its pane). The
 * problem is the first element matching `selector`, or the first one containing `text`.
 */
async function expectCardUnder(page: Page, selector: string, text?: string): Promise<void> {
  await expect(card(page)).toBeVisible();
  const measure = () =>
    page.evaluate(
      ([sel, t]) => {
        const el = [...document.querySelectorAll(sel)].find((e) => t === undefined || (e.textContent ?? '').includes(t));
        const cardEl = document.querySelector('[role="dialog"][aria-label="Problem"]');
        const a = el?.getClientRects()[0];
        if (!cardEl || !a) return null;
        const c = cardEl.getBoundingClientRect();
        return { cardTop: c.top, cardLeft: c.left, cardFont: getComputedStyle(cardEl).fontSize, top: a.top, bottom: a.bottom, left: a.left };
      },
      [selector, text] as const,
    );
  // The card follows its problem after the scroll that brings it into view: wait until it has settled under it.
  await expect
    .poll(async () => {
      const b = await measure();
      return b !== null && b.cardTop - b.bottom >= 0 && b.cardTop - b.bottom <= 12;
    })
    .toBe(true);
  const box = (await measure())!;
  expect(box.cardTop - box.bottom).toBeGreaterThanOrEqual(0);
  expect(box.cardTop - box.bottom).toBeLessThanOrEqual(12);
  expect(box.cardLeft).toBeLessThanOrEqual(box.left + 1);
  expect(box.left - box.cardLeft).toBeLessThan(400);
  // The card is chrome: its text keeps its size.
  expect(box.cardFont).toBe('13px');
}

test.describe('Text size', () => {
  test('applies to page text in Read, Edit, Source and the preview, set from Settings; menus, panels, tree and status bar keep their size', async ({
    page,
  }) => {
    await open(page, 'read', 100);
    const base = await chrome(page);
    const readWidth100 = await page.evaluate(() => document.querySelector('.ge-read__article')!.getBoundingClientRect().width);

    // Settings > Appearance, as a user does it.
    await page.evaluate(() => (location.hash = '#/settings?section=appearance'));
    await page.getByRole('group', { name: 'Text size' }).getByRole('button', { name: '125%' }).click();
    expect(await page.evaluate(() => window.__gitedit.services.settings.value.get().fontScale)).toBe(125);
    await page.evaluate((path) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=read`), PAGE);
    await page.getByRole('heading', { level: 1, name: 'Deploy to production' }).waitFor();
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('.ge-read__article')!).zoom)).toBe('1.25');
    // The column grows with it (as far as the window allows).
    expect(await page.evaluate(() => document.querySelector('.ge-read__article')!.getBoundingClientRect().width)).toBeGreaterThan(readWidth100 * 1.15);
    expect(await chrome(page)).toEqual(base);

    await page.evaluate((path) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=edit`), PAGE);
    await page.locator('.ge-ed-prose h1').waitFor();
    expect(await fontSize(page, '.ge-ed-prose')).toBe('20px');
    expect(await fontSize(page, '.ge-ed-prose h1')).toBe('50px');
    expect(await fontSize(page, '.ge-ed-prose h2')).toBe('30px');
    expect(await fontSize(page, '.ge-ed-prose table')).toBe('18.75px');
    expect(await fontSize(page, '.ge-ed-prose .ge-ed-code .cm-editor')).toBe('16.25px');
    // The code block's bar is chrome.
    expect(await fontSize(page, '.ge-ed-prose .ge-ed-code__bar')).toBe('12px');
    // The column widens like Read's (as far as the window allows).
    expect(await page.evaluate(() => document.querySelector('.ge-ed-article')!.getBoundingClientRect().width)).toBeGreaterThan(readWidth100 * 1.15);
    expect(await chrome(page)).toEqual(base);

    await page.evaluate((path) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=source`), PAGE);
    await page.getByRole('textbox', { name: 'Markdown source' }).waitFor();
    expect(await fontSize(page, '.ge-ed-sourcepane .cm-editor')).toBe('15.625px');
    expect(await page.evaluate(() => document.querySelector('.ge-ed-sourcepane .cm-line')!.getBoundingClientRect().height)).toBeCloseTo(27.5, 0);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('.ge-pagesource__preview-scroller > .ge-markdown')!).zoom)).toBe('1.25');
    // The pane bars ("guides/deploy.md … Line wrap", "Preview … Scroll synced") are chrome.
    expect(await fontSize(page, '.ge-panebar')).toBe('11.5px');
    expect(await chrome(page)).toEqual(base);
  });

  for (const scale of [125, 90]) {
    test(`at ${scale}%: Edit clicks and drags land on the right characters; the problem card opens under its problem`, async ({ page }) => {
      await open(page, 'edit', scale, { problems: true });
      expect(await fontSize(page, '.ge-ed-prose')).toBe(`${16 * (scale / 100)}px`);
      expect(await clickAt(page, '.ge-ed-prose', 'production. It takes about', 15)).toBe('takes about ');
      expect(await clickAt(page, '.ge-ed-prose', 'Deploys are frozen on Fridays', 19)).toBe('on Fridays a');
      expect(await dragOver(page, '.ge-ed-prose', 'merged pull request')).toBe('merged pull request');

      // F8 from the title: the first, then the second problem (also pressed in quick succession), card under each.
      await page.locator('.ge-ed-prose h1').click();
      await page.keyboard.press('F8');
      await expectCardUnder(page, '.ge-ed-prose .ge-ed-problem-active');
      await page.keyboard.press('F8');
      await expect(card(page)).toContainText('2 of 7');
      await expectCardUnder(page, '.ge-ed-prose .ge-ed-problem-active');
      await page.keyboard.press('Escape');
      await expect(card(page)).toBeHidden();
      // Held down (key repeat): each card waits for the editor to scroll to its problem.
      await page.locator('.ge-ed-prose h1').click();
      for (let i = 0; i < 4; i++) await page.keyboard.press('F8');
      await expect(card(page)).toContainText('4 of 7');
      await expectCardUnder(page, '.ge-ed-prose .ge-ed-problem-active');
      await page.keyboard.press('Escape');
      await expect(card(page)).toBeHidden();

      // Hover: the card opens under the underline the pointer rests on.
      const word = page.locator('.ge-ed-prose [data-problem]', { hasText: 'pipline' }).first();
      await word.scrollIntoViewIfNeeded();
      const b = (await word.boundingBox())!;
      await page.mouse.move(b.x + 2, b.y + b.height / 2);
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 4 });
      await expect(card(page)).toContainText('pipline');
      await expectCardUnder(page, '.ge-ed-prose [data-problem]', 'pipline');
    });

    test(`at ${scale}%: Source clicks and drags land on the right characters; F8 opens the card under its problem`, async ({ page }) => {
      await open(page, 'source', scale, { problems: true });
      expect(await fontSize(page, '.ge-ed-sourcepane .cm-editor')).toBe(`${12.5 * (scale / 100)}px`);
      expect(await clickAt(page, '.ge-ed-sourcepane .cm-content', 'production. It takes about', 15)).toBe('takes about ');
      expect(await clickAt(page, '.ge-ed-sourcepane .cm-content', 'Deploys are frozen on Fridays', 19)).toBe('on Fridays a');
      expect(await dragOver(page, '.ge-ed-sourcepane .cm-content', 'merged pull request')).toBe('merged pull request');
      // The line under the pointer is the one the caret goes to (the line numbers follow the text size).
      const gutter = await page.evaluate(() => document.querySelector('.ge-ed-sourcepane .cm-activeLineGutter')!.textContent);
      expect(Number(gutter)).toBeGreaterThan(1);

      await page.keyboard.press('Control+Home');
      await page.keyboard.press('F8');
      await page.keyboard.press('F8');
      await expect(card(page)).toContainText('2 of 7');
      await expectCardUnder(page, '.cm-content .ge-ed-problem-active');
    });
  }

  test('changing the size while a page is open applies at once (Edit and Source)', async ({ page }) => {
    await open(page, 'edit', 100);
    expect(await fontSize(page, '.ge-ed-prose')).toBe('16px');
    await page.evaluate(() => window.__gitedit.services.settings.update({ fontScale: 110 }));
    await expect.poll(() => fontSize(page, '.ge-ed-prose')).toBe('17.6px');
    expect(await clickAt(page, '.ge-ed-prose', 'production. It takes about', 15)).toBe('takes about ');
    await page.evaluate((path) => (location.hash = `#/page?path=${encodeURIComponent(path)}&mode=source`), PAGE);
    await page.getByRole('textbox', { name: 'Markdown source' }).waitFor();
    await page.evaluate(() => window.__gitedit.services.settings.update({ fontScale: 125 }));
    await expect.poll(() => fontSize(page, '.ge-ed-sourcepane .cm-editor')).toBe('15.625px');
    // CodeMirror measured the new line height: clicks still land on the clicked character.
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.ge-ed-sourcepane .cm-line')!.getBoundingClientRect().height))).toBe(28);
    expect(await clickAt(page, '.ge-ed-sourcepane .cm-content', 'Deploys are frozen on Fridays', 19)).toBe('on Fridays a');
  });
});
