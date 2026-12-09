import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServicesProvider } from '../../../services/context';
import { createMockServices } from '../../../services/mock/index';
import { setOverlay, useLocation } from '../../../router';
import { CommandLayer } from '../../../shell/CommandLayer';
import { PageScreen } from '../PageScreen';
import { FIND_HIGHLIGHT_CURRENT, FIND_HIGHLIGHT_MATCH, collectText, findMatches, matchRange } from './readFind';

/**
 * Find on this page in Read mode (F49, FR-EDIT-17): what text is searched and how a match maps back to the DOM
 * (`readFind.ts`), and the bar itself (Mod+F, Enter / Shift+Enter, Esc) on the mock Deploy page. happy-dom has no
 * CSS Custom Highlight API: a fake registry stands in.
 */

const DEPLOY = 'docs/guides/deploy.md';

class FakeHighlight {
  readonly ranges: Range[] = [];
  add(r: Range) {
    this.ranges.push(r);
  }
  get size() {
    return this.ranges.length;
  }
}

function installHighlights(): Map<string, FakeHighlight> {
  const registry = new Map<string, FakeHighlight>();
  // happy-dom's `CSS` is a getter-only global that returns a new object each time: the registry goes onto its prototype.
  Object.defineProperty(Object.getPrototypeOf(globalThis.CSS), 'highlights', { value: registry, configurable: true, writable: true });
  (globalThis as { Highlight?: unknown }).Highlight = FakeHighlight;
  return registry;
}

function removeHighlights(): void {
  delete (Object.getPrototypeOf(globalThis.CSS) as { highlights?: unknown }).highlights;
  delete (globalThis as { Highlight?: unknown }).Highlight;
}

function html(markup: string): HTMLElement {
  const el = document.createElement('article');
  el.innerHTML = markup;
  document.body.append(el);
  return el;
}

const found = (root: HTMLElement, query: string) => {
  const page = collectText(root);
  return findMatches(page, query).map((m) => matchRange(page, m)?.toString() ?? null);
};

describe('readFind: the searchable text (F49)', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('finds words across inline formatting, any case, any whitespace', () => {
    const root = html('<p>Run the <strong>smoke</strong> <code>tests</code>\nagainst staging.</p><p>SMOKE  Tests again</p>');
    expect(found(root, 'smoke tests')).toEqual(['smoke tests', 'SMOKE  Tests']);
    expect(found(root, 'Tests against')).toEqual(['tests\nagainst']);
  });

  it('does not run a match from one block into the next', () => {
    const root = html('<h2>Deploy</h2><p>steps follow</p><ul><li>one</li><li>two</li></ul>');
    expect(found(root, 'deploy steps')).toEqual([]);
    expect(found(root, 'one two')).toEqual([]);
    expect(found(root, 'steps')).toEqual(['steps']);
  });

  it('reads a line break inside a paragraph as a space', () => {
    const root = html('<p>first line<br>second line</p>');
    expect(found(root, 'line second')).toEqual(['linesecond']);
  });

  it('leaves out buttons, formulas, diagrams, screen-reader text and hidden text', () => {
    const root = html(
      [
        '<pre><button type="button" aria-label="Copy code">Copy</button><code>copy this</code></pre>',
        '<p><span class="katex"><span class="katex-mathml">x copy</span></span> after</p>',
        '<svg><text>copy</text></svg>',
        '<p hidden>copy</p>',
        '<p><span class="sr-only">copy</span>shown</p>',
        '<p aria-hidden="true">copy</p>',
      ].join(''),
    );
    expect(found(root, 'copy')).toEqual(['copy']);
  });

  it('maps every match back to its exact text', () => {
    const root = html('<p>a <em>b</em> c</p><p>a b c a b c</p>');
    const page = collectText(root);
    const matches = findMatches(page, 'b c');
    expect(matches.map((m) => matchRange(page, m)?.toString())).toEqual(['b c', 'b c', 'b c']);
  });

  it('stops at the limit', () => {
    const root = html(`<p>${'ab '.repeat(30)}</p>`);
    expect(findMatches(collectText(root), 'ab', 5)).toHaveLength(5);
  });
});

function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}

async function setup(): Promise<void> {
  const services = createMockServices({ startWithRepository: true });
  location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=read`;
  render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <Routes />
    </ServicesProvider>,
  );
  await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
}

const count = () => screen.getByTestId('read-find-count').textContent;
const texts = (registry: Map<string, FakeHighlight>, name: string) => registry.get(name)?.ranges.map((r) => r.toString()) ?? [];

describe('Read mode: find on this page (F49)', { timeout: 20_000 }, () => {
  let registry: Map<string, FakeHighlight>;
  beforeEach(() => {
    registry = installHighlights();
  });
  afterEach(() => {
    cleanup();
    removeHighlights();
    setOverlay(null);
  });

  it('opens with Ctrl+F, highlights every match, steps with Enter and Shift+Enter, closes with Esc', async () => {
    const user = userEvent.setup();
    await setup();
    expect(screen.queryByTestId('read-find')).toBeNull();

    await user.keyboard('{Control>}f{/Control}');
    const input = await screen.findByRole('textbox', { name: 'Find on this page' });
    await waitFor(() => expect(document.activeElement).toBe(input));

    await user.type(input, 'smoke tests');
    // "smoke tests" over a line break in the Pipeline paragraph, in a list item and in the rollback paragraph.
    await waitFor(() => expect(count()).toBe('1 of 3'));
    expect(texts(registry, FIND_HIGHLIGHT_CURRENT)).toEqual(['smoke\ntests']);
    expect(texts(registry, FIND_HIGHLIGHT_MATCH)).toEqual(['smoke tests', 'smoke tests']);

    await user.keyboard('{Enter}');
    expect(count()).toBe('2 of 3');
    expect(registry.get(FIND_HIGHLIGHT_CURRENT)?.ranges[0]?.startContainer.parentElement?.textContent).toBe('Run the smoke tests against staging.');
    await user.keyboard('{Enter}{Enter}');
    expect(count()).toBe('1 of 3');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(count()).toBe('3 of 3');
    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(count()).toBe('1 of 3');

    await user.clear(input);
    await user.type(input, 'no such words here');
    await waitFor(() => expect(count()).toBe('No results'));
    expect(registry.get(FIND_HIGHLIGHT_CURRENT)).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Next match' }).hasAttribute('disabled')).toBe(true);

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('read-find')).toBeNull();
    expect(registry.get(FIND_HIGHLIGHT_MATCH)).toBeUndefined();

    // The words stay for the next Ctrl+F.
    await user.keyboard('{Control>}f{/Control}');
    expect(await screen.findByRole('textbox', { name: 'Find on this page' })).toHaveProperty('value', 'no such words here');
  });

  it('starts with the words selected on the page', async () => {
    const user = userEvent.setup();
    await setup();
    const heading = screen.getByRole('heading', { level: 2, name: 'Pipeline' });
    const range = document.createRange();
    range.selectNodeContents(heading);
    const sel = document.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    await user.keyboard('{Control>}f{/Control}');
    expect(await screen.findByRole('textbox', { name: 'Find on this page' })).toHaveProperty('value', 'Pipeline');
    await waitFor(() => expect(count()).toMatch(/ of /));
  });

  it('closes with the close button and leaves Ctrl+F to a modal overlay', async () => {
    const user = userEvent.setup();
    await setup();
    await user.keyboard('{Control>}f{/Control}');
    await user.click(await screen.findByRole('button', { name: 'Close find' }));
    expect(screen.queryByTestId('read-find')).toBeNull();

    act(() => setOverlay('quick-open'));
    await user.keyboard('{Control>}f{/Control}');
    expect(screen.queryByTestId('read-find')).toBeNull();
  });
});
