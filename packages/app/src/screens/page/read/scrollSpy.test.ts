import { afterEach, describe, expect, it } from 'vitest';
import { blockAtOffset, computeActiveHeading, topVisibleOffset } from './scrollSpy';

/** A scroller with headings at fixed document positions; `scrollTop` moves them (happy-dom has no layout). */
function page(headings: readonly { id: string; y: number; filled?: boolean }[], o: { height?: number; total?: number } = {}) {
  const height = o.height ?? 600;
  const total = o.total ?? 3000;
  const scroller = document.createElement('div');
  const content = document.createElement('div');
  scroller.append(content);
  document.body.append(scroller);
  let scrollTop = 0;
  Object.defineProperties(scroller, {
    clientHeight: { get: () => height },
    scrollHeight: { get: () => total },
    scrollTop: { get: () => scrollTop, set: (v: number) => (scrollTop = v) },
  });
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 100 + height, left: 0, right: 0, width: 0, height, x: 0, y: 100, toJSON: () => ({}) });
  let from = 0;
  for (const h of headings) {
    const block = document.createElement('div');
    block.className = 'ge-block';
    block.dataset['srcFrom'] = String(from);
    block.dataset['srcTo'] = String(from + 50);
    const rect = () => ({
      top: 100 + h.y - scrollTop,
      bottom: 100 + h.y + 200 - scrollTop,
      left: 0,
      right: 0,
      width: 0,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    block.getBoundingClientRect = rect;
    if (h.filled !== false) {
      const el = document.createElement('h2');
      el.id = `user-content-${h.id}`;
      el.getBoundingClientRect = rect;
      block.append(el);
    }
    content.append(block);
    from += 100;
  }
  const items = headings.map((h, i) => ({ id: h.id, from: i * 100 + 10 }));
  return { scroller, content, items, scrollTo: (y: number) => (scrollTop = y) };
}

describe('scroll-spy (FR-MD-10)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('marks the first heading at the top, then the last heading that passed the line', () => {
    const p = page([
      { id: 'pipeline', y: 300 },
      { id: 'deploy-steps', y: 900 },
      { id: 'environments', y: 1500 },
    ]);
    expect(computeActiveHeading(p.scroller, p.content, p.items)).toBe('pipeline');
    p.scrollTo(850);
    expect(computeActiveHeading(p.scroller, p.content, p.items)).toBe('deploy-steps');
    p.scrollTo(1450);
    expect(computeActiveHeading(p.scroller, p.content, p.items)).toBe('environments');
  });

  it('marks the last heading on screen at the end of the page, and uses block wrappers for unfilled blocks', () => {
    const p = page(
      [
        { id: 'production', y: 2300 },
        { id: 'roll-back', y: 2700, filled: false },
      ],
      { total: 3000 },
    );
    p.scrollTo(2400);
    expect(computeActiveHeading(p.scroller, p.content, p.items)).toBe('roll-back');
    expect(blockAtOffset(p.content, 110)?.dataset['srcFrom']).toBe('100');
    expect(computeActiveHeading(p.scroller, p.content, [])).toBeNull();
  });

  it('reports the offset of the first visible block (FR-EDIT-01 position)', () => {
    const p = page([
      { id: 'a', y: 0 },
      { id: 'b', y: 400 },
      { id: 'c', y: 800 },
    ]);
    expect(topVisibleOffset(p.scroller, p.content)).toBe(0);
    p.scrollTo(450);
    expect(topVisibleOffset(p.scroller, p.content)).toBe(100);
  });

  it('reports the page top at the very top, above a first block that starts after the front matter (FR-EDIT-01)', () => {
    const p = page([
      { id: 'a', y: 60 },
      { id: 'b', y: 400 },
    ]);
    // The properties row (the front matter, no block wrapper) sits above the first block, which starts after it.
    for (const el of p.content.querySelectorAll<HTMLElement>('.ge-block')) el.dataset['srcFrom'] = String(Number(el.dataset['srcFrom']) + 120);
    expect(topVisibleOffset(p.scroller, p.content)).toBe(0);
    p.scrollTo(10);
    expect(topVisibleOffset(p.scroller, p.content)).toBe(120);
    // Nothing rendered yet: nothing to report.
    p.content.replaceChildren();
    p.scrollTo(0);
    expect(topVisibleOffset(p.scroller, p.content)).toBeNull();
  });
});
