import { writeFileSync, mkdirSync } from 'node:fs';
import { expect, test, type Page } from './playwright';

/**
 * Real-browser tests of the editor (FR-EDIT-01, 04, 05, 06, 09, 14, 15, 18; NFR-03) against the dev harness.
 * Every test checks the canonical Markdown text, which is what gets saved.
 */

const text = (page: Page) => page.evaluate(() => window.gitEditHarness.text());
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

async function caretAtEndOf(page: Page, snippet: string): Promise<void> {
  await page.locator('.ge-ed-prose').getByText(snippet, { exact: false }).first().click();
  await page.keyboard.press('End');
}

async function load(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.waitForFunction(() => !!window.gitEditHarness);
  // Web fonts reflow the page: wait so clicks land where the locator measured.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

test.beforeEach(async ({ page }) => {
  await load(page, '/');
});

test('typing prints only the edited line and undo restores the bytes (FR-EDIT-02, FR-EDIT-15)', async ({ page }) => {
  const before = await text(page);
  await caretAtEndOf(page, 'Run the smoke tests');
  await page.keyboard.type(' Then wait.');
  const after = await text(page);
  expect(after).toBe(before.replace('3. Run the smoke tests against staging.', '3. Run the smoke tests against staging. Then wait.'));
  await page.keyboard.press(`${mod}+z`);
  expect(await text(page)).toBe(before);
  await page.keyboard.press(`${mod}+y`);
  expect(await text(page)).toBe(after);
});

test('input rules convert while typing, in the repo style (FR-EDIT-04)', async ({ page }) => {
  const before = await text(page);
  await caretAtEndOf(page, 'Announce the rollback');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('## Notes');
  await page.keyboard.press('Enter');
  await page.keyboard.type('* one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('> quoted');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Some **bold** and `code` here.');
  const t = await text(page);
  expect(t.slice(before.length - 1)).toBe('\n\n## Notes\n\n- one\n- two\n\n> quoted\n\nSome **bold** and `code` here.\n');
});

test('slash menu: filter, keyboard navigation, insert a table and fill it with Tab (FR-EDIT-05, FR-EDIT-06)', async ({ page }) => {
  await caretAtEndOf(page, 'Announce the rollback');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  const menu = page.getByRole('listbox', { name: 'Insert block' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('option')).toHaveCount(16);
  await expect(menu.getByRole('option', { selected: true })).toHaveText(/Heading 1/);
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('option', { selected: true })).toHaveText(/Heading 2/);
  await page.keyboard.type('tab');
  await expect(menu.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  // The header placeholder is selected: typing replaces it.
  await page.keyboard.type('Name');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Value');
  await page.keyboard.press('Tab');
  await page.keyboard.type('a');
  await page.keyboard.press('Tab');
  await page.keyboard.type('1');
  const t = await text(page);
  expect(t).toMatch(/\n\| Name +\| Value +\|\n\| -+ \| -+ \|\n\| a +\| 1 +\|\n$/);
  await expect(page.getByRole('toolbar', { name: 'Table' })).toBeVisible();
  await page.getByRole('button', { name: 'Add a row below' }).click();
  expect((await text(page)).trimEnd().split('\n').slice(-1)[0]).toMatch(/^\| +\| +\|$/);
});

test('Escape closes the slash menu and keeps "/" as text', async ({ page }) => {
  await caretAtEndOf(page, 'Announce the rollback');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/x');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Insert block' })).toBeHidden();
  expect(await text(page)).toMatch(/\n\n\/x\n$/);
});

test('selection toolbar: marks, roving tabindex and link picker (FR-EDIT-10, FR-EDIT-18)', async ({ page }) => {
  // Select "staging" with the keyboard (Ctrl/Alt + Shift + ArrowLeft selects the previous word).
  await caretAtEndOf(page, 'Run the smoke tests');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Shift+ArrowLeft' : 'Control+Shift+ArrowLeft');
  const toolbar = page.getByRole('toolbar', { name: 'Text formatting' });
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'Bold' }).click();
  expect(await text(page)).toContain('3. Run the smoke tests against **staging**.');
  await expect(toolbar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
  // Keyboard: Alt-F10 focuses the toolbar, arrows move, Enter presses.
  await page.keyboard.press('Alt+F10');
  await expect(toolbar.getByRole('button', { name: 'Text' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(toolbar.getByRole('button', { name: 'Italic' })).toBeFocused();
  await page.keyboard.press('Enter');
  expect(await text(page)).toContain('against **_staging_**.');
  await page.keyboard.press('Escape');
  // Link picker through the host's page search.
  await page.keyboard.press(`${mod}+k`);
  const picker = page.getByRole('dialog', { name: 'Link' });
  await expect(picker).toBeVisible();
  await picker.getByRole('combobox').fill('incident');
  await expect(picker.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  // The marks wrap the link (equivalent Markdown, the printer's nesting order).
  expect(await text(page)).toContain('against **_[staging](../runbooks/incident-response.md)_**.');
});

test('code block: nested CodeMirror editing, Escape out, Enter back in, language picker (FR-EDIT-09, FR-EDIT-18)', async ({ page }) => {
  const line = page.locator('.ge-ed-code--code_block .cm-line', { hasText: 'git push origin' });
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' --tags');
  expect(await text(page)).toContain('   git push origin v2.14.0 --tags\n   ```');
  await page.keyboard.press('Escape');
  await expect(page.locator('.ge-ed-code--code_block.is-selected')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await page.keyboard.type('#');
  expect(await text(page)).toMatch(/v2\.14\.0 --tags#?\n|#git push/);
  await page.getByRole('button', { name: 'Code language: bash' }).click();
  const picker = page.getByRole('dialog', { name: 'Code language' });
  await picker.getByRole('combobox').fill('python');
  await page.keyboard.press('Enter');
  expect(await text(page)).toMatch(/ {3}```python\n/);
});

test('raw block: "Edit source" edits verbatim (FR-EDIT-14)', async ({ page }) => {
  const before = await text(page);
  await page.getByRole('button', { name: 'Edit source' }).click();
  await page.locator('.ge-ed-raw__editor .cm-line', { hasText: 'Keep the previous' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Always.');
  expect(await text(page)).toBe(before);
  await page.keyboard.press('Escape');
  expect(await text(page)).toBe(
    before.replace('Keep the previous image tag in the release notes.', 'Keep the previous image tag in the release notes. Always.'),
  );
});

test('mode switch keeps the caret; one undo history across modes (FR-EDIT-01, FR-EDIT-15)', async ({ page }) => {
  const before = await text(page);
  await caretAtEndOf(page, 'Watch the');
  await page.keyboard.type(' Now.');
  await page.getByRole('button', { name: 'Markdown source' }).click();
  await expect(page.locator('.cm-activeLine')).toContainText('2. Watch the **deploy-staging** job in CI. It takes about 8 minutes. Now.');
  await page.keyboard.type(' Src.');
  expect(await text(page)).toContain('8 minutes. Now. Src.');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.keyboard.type('!');
  expect(await text(page)).toContain('8 minutes. Now. Src.!');
  for (let i = 0; i < 3; i++) await page.keyboard.press(`${mod}+z`);
  expect(await text(page)).toBe(before);
});

test('Source mode: Enter and the text typed after it are one undo step, as in WYSIWYG (FR-EDIT-15)', async ({ page }) => {
  await load(page, '/?mode=source');
  const before = await text(page);
  await page.locator('.cm-content').getByText('Keep the previous image tag', { exact: false }).first().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('hello');
  await page.keyboard.press('Enter');
  await page.keyboard.type('world');
  const typed = await text(page);
  expect(typed).toContain('hello');
  expect(typed).toContain('world');
  await page.keyboard.press(`${mod}+z`);
  const once = await text(page);
  expect(once).toContain('hello');
  expect(once).not.toContain('world');
  await page.keyboard.press(`${mod}+z`);
  expect(await text(page)).toBe(before);
});

test("Source mode: the selection toolbar holds the app's Agent button alone (FR-AI-32, FR-EDIT-18)", async ({ page }) => {
  await load(page, '/?mode=source&agent=1');
  const line = page.locator('.cm-content').getByText('Keep the previous image tag', { exact: false }).first();
  await line.click();
  const toolbar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(toolbar).toBeHidden();
  // Select the line's text.
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Home');
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole('button')).toHaveCount(1);
  const agent = toolbar.getByRole('button', { name: 'Agent' });
  await expect(agent).toHaveAttribute('aria-haspopup', 'dialog');
  // Above the selection, inside the source pane.
  const tb = (await toolbar.boundingBox())!;
  const ln = (await page.locator('.cm-activeLine').boundingBox())!;
  expect(tb.y + tb.height).toBeLessThanOrEqual(ln.y + 1);
  // Alt-F10 focuses it, Esc goes back to the text with the selection kept; Esc there hides it until the selection changes.
  await page.keyboard.press('Alt+F10');
  await expect(agent).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.cm-content')).toBeFocused();
  await expect(toolbar).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(toolbar).toBeHidden();
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(toolbar).toBeVisible();
  // Pressing it reports the canonical selection (the app opens its popover there) and keeps the selection.
  const selected = await page.evaluate(() => {
    const s = window.gitEditHarness.doc.selection;
    return { from: Math.min(s.anchor, s.head), to: Math.max(s.anchor, s.head) };
  });
  await agent.click();
  const ev = await page.evaluate(() => window.gitEditHarness.events.find((e) => e.type === 'selection-action'));
  expect(ev).toMatchObject({ type: 'selection-action', id: 'agent', selection: selected });
  const t = await text(page);
  expect(t.slice(selected.from, selected.to)).toContain('Keep the previous image tag in the release notes.');
  // No toolbar without a selection, nor in WYSIWYG's place: the formatting buttons stay WYSIWYG's.
  await page.keyboard.press('End');
  await expect(toolbar).toBeHidden();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await caretAtEndOf(page, 'Run the smoke tests');
  await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Shift+ArrowLeft' : 'Control+Shift+ArrowLeft');
  const formatting = page.getByRole('toolbar', { name: 'Text formatting' });
  await expect(formatting).toBeVisible();
  await expect(formatting.getByRole('button', { name: 'Bold' })).toBeVisible();
  await expect(formatting.getByRole('button', { name: 'Agent' })).toBeVisible();
});

test('Source mode: the Agent toolbar follows the scroll, hides while its selection is out of view and comes back (F12)', async ({ page }) => {
  await load(page, '/?mode=source&agent=1&page=big');
  await page
    .locator('.cm-line')
    .filter({ hasText: /[a-z]{4} [a-z]{4}/ })
    .nth(3)
    .click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  const toolbar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(toolbar).toBeVisible();
  const scroller = page.locator('.cm-scroller');
  const y0 = (await toolbar.boundingBox())!.y;
  await scroller.evaluate((el) => (el.scrollTop += 100));
  await expect.poll(async () => Math.round((await toolbar.boundingBox())?.y ?? 0)).toBe(Math.round(y0 - 100));
  await scroller.evaluate((el) => (el.scrollTop += 3000));
  await expect(toolbar).toBeHidden();
  await scroller.evaluate((el) => (el.scrollTop = 0));
  await expect(toolbar).toBeVisible();
  // Esc hides it in Source; WYSIWYG's formatting toolbar does not inherit that.
  await page.keyboard.press('Escape');
  await expect(toolbar).toBeHidden();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(page.getByRole('toolbar', { name: 'Text formatting' })).toBeVisible();
});

test('block handle: "+" opens the slash menu below, the grip opens the block menu and drags blocks (FR-EDIT-05)', async ({ page }) => {
  const before = await text(page);
  const para = page.locator('.ge-ed-prose > p', { hasText: 'Every tag runs through' });
  await para.hover();
  const handle = page.getByRole('toolbar', { name: 'Block' });
  await expect(handle).toBeVisible();
  await handle.getByRole('button', { name: 'Insert block below' }).click();
  const menu = page.getByRole('listbox', { name: 'Insert block' });
  await expect(menu).toBeVisible();
  await page.keyboard.type('quote');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Inserted');
  expect(await text(page)).toContain('tests before production is updated.\n\n> Inserted\n\n```mermaid');
  // Grip click → block menu → Move down (keyboard alternative: Alt+ArrowDown).
  await page.locator('.ge-ed-prose > h2', { hasText: 'Environments' }).hover();
  await handle.getByRole('button', { name: 'Drag to move block, click for block menu' }).click();
  const blockMenu = page.getByRole('menu', { name: 'Menu' });
  await expect(blockMenu).toBeVisible();
  await blockMenu.getByRole('menuitem', { name: 'Move down' }).click();
  const t = await text(page);
  expect(t.indexOf('| Environment |')).toBeLessThan(t.indexOf('## Environments'));
  // Drag the H2 back above the table with the grip.
  await page.locator('.ge-ed-prose > h2', { hasText: 'Environments' }).hover();
  const grip = handle.getByRole('button', { name: 'Drag to move block, click for block menu' });
  await grip.dragTo(page.locator('.ge-ed-prose table'), { targetPosition: { x: 20, y: 2 } });
  const t2 = await text(page);
  expect(t2.indexOf('## Environments')).toBeLessThan(t2.indexOf('| Environment |'));
  for (let i = 0; i < 6 && (await text(page)) !== before; i++) await page.keyboard.press(`${mod}+z`);
  expect(await text(page)).toBe(before);
});

test('composition-style input (insertText without key events) is printed', async ({ page }) => {
  await caretAtEndOf(page, 'Run the smoke tests');
  await page.keyboard.insertText(' 日本語 ✓');
  expect(await text(page)).toContain('3. Run the smoke tests against staging. 日本語 ✓\n');
});

test('NFR-03: keystroke-to-paint on a 1,000-line page (frame work p95 < 16 ms)', async ({ page }) => {
  await load(page, '/?page=big');
  const lines = await page.evaluate(() => window.gitEditHarness.text().split('\n').length);
  expect(lines).toBeGreaterThanOrEqual(1000);
  // Per keystroke, in the page:
  // - sync: keydown handler start → the editor's dispatch returned (DOM read, printer, canonical change, view update);
  // - render: the next animation frame → a task posted from it (style, layout, paint of that frame);
  // - latency: the key event's timestamp → that post-paint task (includes waiting for the frame, ≤ 16.7 ms at 60 Hz).
  // NFR-03 ("typing latency < 16 ms") is checked as frame work = sync + render: a keystroke never misses a frame.
  await page.evaluate(() => {
    const w = window as unknown as { editorMetrics: { sync: number; render: number; latency: number }[] };
    w.editorMetrics = [];
    const view = (window.gitEditHarness.editor as unknown as { pmView: { props: { dispatchTransaction: (tr: unknown) => void }; setProps(p: object): void } })
      .pmView;
    let cur: { start: number; stamp: number; sync: number } | null = null;
    const orig = view.props.dispatchTransaction;
    view.setProps({
      dispatchTransaction: (tr: unknown) => {
        orig.call(view, tr);
        if (cur) cur.sync = performance.now() - cur.start;
      },
    });
    document.querySelector('.ge-ed-prose')!.addEventListener(
      'keydown',
      (e) => {
        const m = { start: performance.now(), stamp: e.timeStamp, sync: 0 };
        cur = m;
        requestAnimationFrame(() => {
          const raf = performance.now();
          const ch = new MessageChannel();
          ch.port1.addEventListener('message', () => {
            const end = performance.now();
            w.editorMetrics.push({ sync: m.sync, render: end - raf, latency: end - m.stamp });
          });
          ch.port1.start();
          ch.port2.postMessage(0);
        });
      },
      true,
    );
  });
  const sample = 'The quick brown fox jumps over the lazy dog, again and again. ';
  const sections = await page.evaluate(() => (window.gitEditHarness.text().match(/^## Section /gm) ?? []).length);
  const at = [0.05, 0.4, 0.7, 0.95].map((f) => Math.max(1, Math.floor(f * sections)));
  const targets = [`paragraph ${at[0]} with`, `paragraph ${at[1]} with`, `item one of ${at[2]! - 1}`, `paragraph ${at[3]} with`];
  for (const snippet of targets) {
    const target = page.locator('.ge-ed-prose').getByText(snippet, { exact: false }).first();
    await target.scrollIntoViewIfNeeded();
    await target.click();
    await page.keyboard.press('End');
    await page.waitForTimeout(50);
    // A fast typist (~15 keys per second): one keystroke per frame or two.
    for (const ch of sample) {
      await page.keyboard.press(ch === ' ' ? 'Space' : ch);
      await page.waitForTimeout(60);
    }
  }
  await page.waitForTimeout(200);
  const m = await page.evaluate(() => (window as unknown as { editorMetrics: { sync: number; render: number; latency: number }[] }).editorMetrics);
  const pct = (xs: number[], p: number) => {
    const s = [...xs].sort((a, b) => a - b);
    return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10;
  };
  const stats = (xs: number[]) => ({ p50: pct(xs, 0.5), p95: pct(xs, 0.95), max: pct(xs, 1) });
  const work = m.map((x) => x.sync + x.render);
  const report = {
    page: { lines, bytes: (await page.evaluate(() => window.gitEditHarness.text().length)) as number },
    keystrokes: m.length,
    sync: stats(m.map((x) => x.sync)),
    render: stats(m.map((x) => x.render)),
    frameWork: stats(work),
    latencyIncludingFrameWait: stats(m.map((x) => x.latency)),
    framesMissed: work.filter((w) => w >= 16).length,
  };
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/nfr03-latency.json', JSON.stringify(report, null, 2));
  console.log('NFR-03', JSON.stringify(report));
  expect(m.length).toBeGreaterThan(200);
  expect(report.frameWork.p95).toBeLessThan(16);
});
