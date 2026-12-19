import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from './playwright';

/**
 * Checks problems in a real browser (FR-CHECK-06, 07, 08; NFR-03) against the dev harness with `?problems=demo`:
 * underline styles, the hover card, fixes and actions, F8 / Shift-F8 / Mod-. / Escape in both modes, and the
 * keystroke-to-paint budget with 500 problems on the 1,000-line page.
 */

const text = (page: Page) => page.evaluate(() => window.gitEditHarness.text());
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

async function load(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.waitForFunction(() => !!window.gitEditHarness);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

const mark = (page: Page, id: string) => page.locator(`.ge-ed-prose [data-problem="${id}"]`).first();
const card = (page: Page) => page.getByRole('dialog', { name: 'Problem' });
const problemEvents = (page: Page) => page.evaluate(() => window.gitEditHarness.events.map((e) => JSON.parse(JSON.stringify(e)) as Record<string, unknown>));

test.beforeEach(async ({ page }) => {
  await load(page, '/?problems=demo');
});

test('underlines: wavy red errors, wavy amber warnings, dotted grey info, code at its spot (FR-CHECK-07, F34)', async ({ page }) => {
  const look = await page.evaluate(() => {
    const color = (v: string) => {
      const probe = document.createElement('span');
      probe.style.color = `var(${v})`;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    };
    const of = (id: string) => {
      const el = document.querySelector(`.ge-ed-prose [data-problem="${id}"]`) as HTMLElement;
      const cs = getComputedStyle(el);
      return {
        text: el.textContent,
        line: cs.textDecorationLine,
        style: cs.textDecorationStyle,
        color: cs.textDecorationColor,
        outline: cs.outlineStyle,
        outlineColor: cs.outlineColor,
        cls: el.className,
      };
    };
    return {
      tokens: { danger: color('--ge-danger'), warning: color('--ge-warning'), tertiary: color('--ge-text-tertiary') },
      link: of('link'),
      spell: of('spell'),
      heading: of('heading'),
      tag: of('tag'),
      tagInCode: document.querySelector('.ge-ed-code .cm-content [data-problem="tag"]') !== null,
      outlined: document.querySelectorAll('.ge-ed-problem-block').length,
      linkUnderline: getComputedStyle(document.querySelector('.ge-ed-prose [data-problem="link"]')!.closest('a')!).textDecorationLine,
    };
  });
  // A broken link's destination shows on the link text; the link's own underline gives way to the wavy one.
  expect(look.link).toMatchObject({ text: 'hotfix process', line: 'underline', style: 'wavy', color: look.tokens.danger });
  expect(look.linkUnderline).toBe('none');
  expect(look.spell).toMatchObject({ text: 'pipline', line: 'underline', style: 'wavy', color: look.tokens.warning });
  expect(look.heading).toMatchObject({ text: 'Staging', line: 'underline', style: 'dotted', color: look.tokens.tertiary });
  // A problem in a code block is underlined at its spot in the block's nested editor (F34); no block is outlined.
  expect(look.tag).toMatchObject({ text: 'v2.14.0', line: 'underline', style: 'dotted', color: look.tokens.tertiary });
  expect(look.tagInCode).toBe(true);
  expect(look.outlined).toBe(0);
  mkdirSync('test-results', { recursive: true });
  await page.locator('.ge-ed-prose').screenshot({ path: 'test-results/problems-underlines.png' });
});

test('hovering an underline opens the card after a short delay; leaving closes it', async ({ page }) => {
  await mark(page, 'spell').hover();
  const c = card(page);
  await expect(c).toBeVisible();
  await expect(c).toContainText('Warning');
  await expect(c).toContainText('spelling/misspelled');
  await expect(c).toContainText('2 of 6');
  await expect(c).toContainText('Possible misspelling: “pipline” (English)');
  await expect(c.getByRole('button', { name: 'pipeline', exact: true })).toHaveClass(/is-primary/);
  await expect(c.getByRole('button', { name: 'Add to project dictionary' })).toHaveAttribute('title', 'Press to add to project dictionary');
  // Below the word, inside the editor.
  const word = await mark(page, 'spell').boundingBox();
  const box = await c.boundingBox();
  expect(box!.y).toBeGreaterThan(word!.y + word!.height - 1);
  expect(Math.abs(box!.x - word!.x)).toBeLessThan(40);
  // The card stays while the pointer moves onto it.
  await page.mouse.move(box!.x + 20, box!.y + 10, { steps: 4 });
  await page.waitForTimeout(500);
  await expect(c).toBeVisible();
  await c.screenshot({ path: 'test-results/problems-card.png' });
  // Hovering does not take the focus or move the caret.
  expect(await page.evaluate(() => document.activeElement?.classList.contains('ge-ed-prose'))).toBe(true);
  await page.locator('.ge-ed-prose h1').hover();
  await expect(c).toBeHidden();
});

test('hovering an underline inside a code block opens its card too (F34)', async ({ page }) => {
  await mark(page, 'tag').hover();
  const c = card(page);
  await expect(c).toBeVisible();
  await expect(c).toContainText('leftovers/placeholder');
  const word = await mark(page, 'tag').boundingBox();
  const box = await c.boundingBox();
  expect(box!.y).toBeGreaterThan(word!.y + word!.height - 1);
  expect(Math.abs(box!.x - word!.x)).toBeLessThan(40);
});

test('a fix button changes the text as one undo step; action buttons reach the app (FR-CHECK-08)', async ({ page }) => {
  const before = await text(page);
  await mark(page, 'term').hover();
  await card(page).getByRole('button', { name: 'Change to GitHub' }).click();
  expect(await text(page)).toBe(before.replace('job in Github CI', 'job in GitHub CI'));
  await expect(card(page)).toBeHidden();
  await expect(page.locator('.ge-ed-prose [data-problem="term"]')).toHaveCount(0);
  expect((await problemEvents(page)).filter((e) => e['type'] === 'problem-fix')).toEqual([{ type: 'problem-fix', id: 'term', fixIndex: 0 }]);
  // The editor keeps the focus: undo is one step.
  await page.keyboard.press(`${mod}+z`);
  expect(await text(page)).toBe(before);
  // "Ignore once": the harness (like the app) drops the problem.
  await mark(page, 'link').hover();
  await card(page).getByRole('button', { name: 'Ignore once' }).click();
  await expect(page.locator('.ge-ed-prose [data-problem="link"]')).toHaveCount(0);
  await expect(card(page)).toBeHidden();
  expect((await problemEvents(page)).filter((e) => e['type'] === 'problem-action')).toEqual([{ type: 'problem-action', id: 'link', action: 'ignore-once' }]);
  // Typing into a problem removes its underline and reports it once.
  await mark(page, 'spell').click();
  await page.keyboard.type('x');
  await expect(page.locator('.ge-ed-prose [data-problem="spell"]')).toHaveCount(0);
  expect((await problemEvents(page)).filter((e) => e['type'] === 'problems-changed')).toEqual([{ type: 'problems-changed', ids: ['spell'] }]);
});

test('F8 / Shift+F8 walk the problems; Mod+. opens the card at the cursor; Escape returns to the editor (FR-CHECK-06)', async ({ page }) => {
  await page.locator('.ge-ed-prose h1').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('F8');
  const c = card(page);
  await expect(c).toBeVisible();
  await expect(c).toContainText('link/broken-internal');
  await expect(c).toContainText('1 of 6');
  // The link's text is selected (its destination is not shown in WYSIWYG).
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('hotfix process');
  await page.keyboard.press('F8');
  await expect(c).toContainText('spelling/misspelled');
  await expect(c).toContainText('2 of 6');
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('pipline');
  await page.keyboard.press('Shift+F8');
  await expect(c).toContainText('1 of 6');
  // The card's own arrows keep the keyboard in the card.
  await c.getByRole('button', { name: 'Next problem' }).focus();
  await page.keyboard.press('Enter');
  await expect(c).toContainText('2 of 6');
  await expect(c.getByRole('button', { name: 'Next problem' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(c).toBeHidden();
  expect(await page.evaluate(() => document.activeElement?.classList.contains('ge-ed-prose'))).toBe(true);
  // Mod+. on a problem: the card opens with the first fix focused; Enter applies it.
  const before = await text(page);
  await page.evaluate(() => {
    const t = window.gitEditHarness.text();
    const at = t.indexOf('the the') + 5;
    window.gitEditHarness.editor.setPosition({ selection: { anchor: at, head: at } });
  });
  await page.keyboard.press(`${mod}+Period`);
  await expect(c).toBeVisible();
  await expect(c).toContainText('spelling/repeated-word');
  await expect(c.getByRole('button', { name: 'Remove the second “the”' })).toBeFocused();
  await page.keyboard.press('Enter');
  expect(await text(page)).toBe(before.replace('Run the the smoke', 'Run the smoke'));
  await expect(c).toBeHidden();
  expect(await page.evaluate(() => document.activeElement?.classList.contains('ge-ed-prose'))).toBe(true);
  await page.keyboard.press(`${mod}+z`);
  expect(await text(page)).toBe(before);
});

test('Source mode: exact underlines, F8 selects the exact range, the card works the same', async ({ page }) => {
  await page.getByRole('button', { name: 'Markdown source' }).click();
  await expect(page.locator('.cm-content [data-problem="link"]')).toHaveText('../runbooks/incident-response.md');
  const style = await page.evaluate(() => getComputedStyle(document.querySelector('.cm-content [data-problem="spell"]')!).textDecorationStyle);
  expect(style).toBe('wavy');
  await page.evaluate(() => window.gitEditHarness.editor.setPosition({ selection: { anchor: 0, head: 0 } }));
  await page.keyboard.press('F8');
  const c = card(page);
  await expect(c).toBeVisible();
  await expect(c).toContainText('1 of 6');
  const sel = await page.evaluate(() => window.gitEditHarness.doc.selection);
  const t = await text(page);
  expect(t.slice(sel.anchor, sel.head)).toBe('../runbooks/incident-response.md');
  await page.keyboard.press('F8');
  await page.keyboard.press('F8');
  await expect(c).toContainText('3 of 6');
  await expect(c).toContainText('leftovers/placeholder');
  await page.keyboard.press('Escape');
  await expect(c).toBeHidden();
  await page.locator('.cm-content [data-problem="term"]').hover();
  await expect(c).toBeVisible();
  await expect(c).toContainText('terms/glossary');
  await c.screenshot({ path: 'test-results/problems-card-source.png' });
  await c.getByRole('button', { name: 'Change to GitHub' }).click();
  expect(await text(page)).toContain('job in GitHub CI');
  await expect(c).toBeHidden();
  await expect(page.locator('.cm-content [data-problem="term"]')).toHaveCount(0);
});

test('NFR-03 with 500 problems: keystroke-to-paint on a 1,000-line page (frame work p95 < 16 ms)', async ({ page }) => {
  await load(page, '/?page=big&problems=demo');
  const setup = await page.evaluate(async () => {
    const h = window.gitEditHarness;
    const list = h.problems();
    const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    let t = performance.now();
    h.editor.problems.set([]);
    const clear = performance.now() - t;
    await frame();
    t = performance.now();
    h.editor.problems.set(list);
    const setAll = performance.now() - t;
    await frame();
    t = performance.now();
    h.editor.problems.set(list);
    const setSame = performance.now() - t;
    t = performance.now();
    h.editor.setMode('source');
    const toSource = performance.now() - t;
    await frame();
    t = performance.now();
    h.editor.setMode('wysiwyg');
    const toWysiwyg = performance.now() - t;
    await frame();
    t = performance.now();
    h.editor.problems.next();
    const f8 = performance.now() - t;
    await frame();
    return {
      problems: list.length,
      shown: h.editor.problems.state.get().count,
      decorated: new Set(Array.from(document.querySelectorAll('.ge-ed-prose [data-problem]')).map((el) => el.getAttribute('data-problem'))).size,
      ms: { clear, setAll, setSame, toSource, toWysiwyg, f8 },
    };
  });
  expect(setup.problems).toBe(500);
  expect(setup.shown).toBe(500);
  expect(setup.decorated).toBe(500);
  await page.keyboard.press('Escape');
  const lines = await page.evaluate(() => window.gitEditHarness.text().split('\n').length);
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
  const round = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 10) / 10]));
  const report = {
    page: { lines, bytes: (await page.evaluate(() => window.gitEditHarness.text().length)) as number },
    problems: {
      set: setup.problems,
      shownAfterTyping: await page.evaluate(() => window.gitEditHarness.editor.problems.state.get().count),
      ms: round(setup.ms),
    },
    keystrokes: m.length,
    sync: stats(m.map((x) => x.sync)),
    render: stats(m.map((x) => x.render)),
    frameWork: stats(work),
    latencyIncludingFrameWait: stats(m.map((x) => x.latency)),
    framesMissed: work.filter((w) => w >= 16).length,
  };
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/nfr03-latency-problems.json', JSON.stringify(report, null, 2));
  console.log('NFR-03 (500 problems)', JSON.stringify(report));
  expect(m.length).toBeGreaterThan(200);
  expect(report.frameWork.p95).toBeLessThan(16);
  // Typing next to problems removes only those it touched.
  expect(report.problems.shownAfterTyping).toBeGreaterThan(480);
});
