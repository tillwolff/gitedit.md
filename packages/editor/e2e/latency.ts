import type { Page } from './playwright';

interface KeystrokeMetric {
  readonly sync: number;
  readonly render: number;
  readonly latency: number;
}

/**
 * Measures every keystroke in the WYSIWYG view of the page:
 * - sync: keydown handler start → the editor's dispatch returned (DOM read, printer, canonical change, view update);
 * - render: the next animation frame → a task posted from it (style, layout, paint of that frame);
 * - latency: the key event's timestamp → that post-paint task (includes waiting for the frame, ≤ 16.7 ms at 60 Hz).
 * NFR-03 ("typing latency < 16 ms") is checked as frame work = sync + render: a keystroke never misses a frame.
 */
export async function measureKeystrokes(page: Page): Promise<void> {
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
}

/** Types a sentence at the end of four paragraphs spread over the big page, like a fast typist (~15 keys per second). */
export async function typeAcrossPage(page: Page): Promise<void> {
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
    // One keystroke per frame or two.
    for (const ch of sample) {
      await page.keyboard.press(ch === ' ' ? 'Space' : ch);
      await page.waitForTimeout(60);
    }
  }
  await page.waitForTimeout(200);
}

/** Percentiles (ms, one decimal) of the keystrokes {@link measureKeystrokes} recorded. */
export async function keystrokeReport(page: Page) {
  const m = await page.evaluate(() => (window as unknown as { editorMetrics: KeystrokeMetric[] }).editorMetrics);
  const pct = (xs: number[], p: number) => {
    const s = [...xs].sort((a, b) => a - b);
    return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10;
  };
  const stats = (xs: number[]) => ({ p50: pct(xs, 0.5), p95: pct(xs, 0.95), max: pct(xs, 1) });
  const work = m.map((x) => x.sync + x.render);
  return {
    keystrokes: m.length,
    sync: stats(m.map((x) => x.sync)),
    render: stats(m.map((x) => x.render)),
    frameWork: stats(work),
    latencyIncludingFrameWait: stats(m.map((x) => x.latency)),
    framesMissed: work.filter((w) => w >= 16).length,
  };
}
