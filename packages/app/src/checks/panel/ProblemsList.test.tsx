// Real React scheduling on purpose: no `act()` (and no Testing Library, which turns the act environment on), so
// passive effects are deferred the way they are in the app.
import { useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ProblemView } from '../../services/types';
import { rowsOf } from './model';
import { ProblemsList } from './ProblemsList';

// happy-dom has no layout: size the list's scroll viewport so the virtualizer renders every row.
const isScroller = (el: HTMLElement) => el.classList?.contains('ge-problems__scroll') === true;
const sizes = ['offsetHeight', 'offsetWidth', 'clientHeight', 'scrollHeight'] as const;
const saved = sizes.map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)] as const);
const sizeOf: Record<(typeof sizes)[number], (el: HTMLElement) => number> = {
  offsetHeight: (el) => (isScroller(el) ? 600 : 0),
  offsetWidth: (el) => (isScroller(el) ? 1160 : 0),
  clientHeight: (el) => (isScroller(el) ? 600 : 0),
  scrollHeight: (el) => (isScroller(el) ? Number.parseFloat((el.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0 : 0),
};
for (const k of sizes)
  Object.defineProperty(HTMLElement.prototype, k, {
    configurable: true,
    get(this: HTMLElement) {
      return sizeOf[k](this);
    },
  });
afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(HTMLElement.prototype, k, d);
    else Reflect.deleteProperty(HTMLElement.prototype, k);
  }
});

const problem = (id: string, page: string, message: string, line: number): ProblemView => ({
  id,
  page,
  pageTitle: page,
  rule: 'spelling/misspelled',
  category: 'spelling',
  severity: 'warning',
  message,
  from: line,
  to: line + 1,
  line,
  column: 1,
  quote: { prefix: '', exact: 'x', suffix: '' },
  fixes: [],
  actions: [],
  status: 'open',
});

const ROWS = rowsOf(
  [
    {
      page: 'docs/rollback.md',
      title: 'Roll back',
      problems: [problem('a1', 'docs/rollback.md', 'Merge conflict markers', 1), problem('a2', 'docs/rollback.md', 'pipline', 2)],
    },
    {
      page: 'docs/deploy.md',
      title: 'Deploy',
      problems: [problem('b1', 'docs/deploy.md', 'the the', 3), problem('b2', 'docs/deploy.md', 'Heading level skipped', 4)],
    },
  ],
  new Set(),
);

/** The panel store's `focusKey` (the tab stop). */
const focusKeys = createStore<{ focusKey: string | null; set(key: string | null): void }>()((set) => ({
  focusKey: null,
  set: (focusKey) => set({ focusKey }),
}));

/** A render of the host that does not come from input (set once it is mounted). */
const host = { rerender: () => {} };
/** Called in a microtask after the next commit: before React runs that commit's deferred passive effects. */
let afterCommit: (() => void) | null = null;
const opened: string[] = [];

function Host() {
  const [, setTick] = useState(0);
  const focusKey = useStore(focusKeys, (s) => s.focusKey);
  useLayoutEffect(() => {
    host.rerender = () => setTick((t) => t + 1);
  }, []);
  // Every commit of the host.
  useLayoutEffect(() => {
    const fn = afterCommit;
    afterCommit = null;
    if (fn) queueMicrotask(fn);
  });
  return (
    <ProblemsList
      rows={ROWS}
      docsRoot="docs"
      selectedId={null}
      focusKey={focusKey}
      onFocusKey={focusKeys.getState().set}
      onOpen={(p) => void opened.push(p.id)}
      onExpand={() => {}}
    />
  );
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keyOf = (el: Element | null) => el?.getAttribute('data-key') ?? el?.tagName ?? null;
const row = (key: string) => container!.querySelector<HTMLElement>(`[data-key="${key}"]`)!;
const press = (key: string, target: Element | null = document.activeElement) =>
  target!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

let root: Root | null = null;
let container: HTMLElement | null = null;

async function mount() {
  focusKeys.setState({ focusKey: null });
  opened.length = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  root.render(<Host />);
  await wait(30);
  // A click on the "pipline" row: it has the focus and the tab stop.
  row('problem:a2').click();
  await wait(30);
  expect(keyOf(document.activeElement)).toBe('problem:a2');
  expect(opened).toEqual(['a2']);
  opened.length = 0;
}

afterEach(async () => {
  root?.unmount();
  container?.remove();
  root = null;
  container = null;
  afterCommit = null;
  await wait(5);
});

describe('ProblemsList keyboard focus', () => {
  it('End moves the focus with the tab stop', async () => {
    await mount();
    setTimeout(() => press('End'), 0);
    await wait(30);
    expect(focusKeys.getState().focusKey).toBe('problem:b2');
    expect(keyOf(document.activeElement)).toBe('problem:b2');
  });

  it('a key pressed after a render that did not come from input, before its passive effects ran, still moves the focus', async () => {
    await mount();
    // A render from a timer or an observer (the virtualizer's): its passive effects are deferred to a later task, and
    // React runs them first when the key's update is rendered.
    setTimeout(() => {
      afterCommit = () => press('End');
      host.rerender();
    }, 0);
    await wait(60);
    expect(focusKeys.getState().focusKey).toBe('problem:b2');
    expect(row('problem:b2').tabIndex).toBe(0);
    // Regression: the late effect of the earlier render focused the old row ("pipline") again.
    expect(keyOf(document.activeElement)).toBe('problem:b2');
  });

  it('keys act on the focused row, which becomes the tab stop, also when it got the focus without the list', async () => {
    await mount();
    // Assistive technology (or code) moves the focus to a row that is not the tab stop.
    row('problem:b1').focus();
    await wait(10);
    expect(focusKeys.getState().focusKey).toBe('problem:b1');
    expect(row('problem:b1').tabIndex).toBe(0);
    expect(row('problem:a2').tabIndex).toBe(-1);
    press('ArrowDown');
    await wait(10);
    expect(keyOf(document.activeElement)).toBe('problem:b2');
    press('Enter');
    expect(opened).toEqual(['b2']);
  });
});
