import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorController } from '@gitedit/editor';
import { ServicesProvider } from '../../../services/context';
import { createMockServices, type MockAppServices } from '../../../services/mock/index';
import type { ProblemView } from '../../../services/types';
import { navigate, parseLocation, useLocation } from '../../../router';
import { useUiStore } from '../../../store';
import { CommandLayer } from '../../../shell/CommandLayer';
import { revealProblem, useRevealStore } from '../../../checks/reveal';
import { resetProblemsPanelStore, useProblemsPanelStore } from '../../../checks/panel/store';
import { PageScreen } from '../PageScreen';
import { activePageEditor } from '../edit/sharedEditor';
import { OUTLINE_MS, PROBLEM_HIGHLIGHTS, findTextRange, supportsHighlights, visibleParts } from './readReveal';

/**
 * "Go to problem" in Read mode and for outdated problems (FR-CHECK-06, FR-CHECK-07): the range is scrolled to and
 * highlighted with the CSS Custom Highlight API (happy-dom has none: a fake registry stands in), else outlined; an
 * outdated problem opens the page at the top with a note.
 */

const DEPLOY = 'docs/guides/deploy.md';
const ROLLBACK = 'docs/guides/rollback.md';
const CLI = 'docs/reference/cli.md';

class FakeHighlight {
  readonly ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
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

function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}

async function setup(mode: 'read' | 'edit' = 'read', latencyMs = 0): Promise<MockAppServices> {
  const services = createMockServices({ startWithRepository: true, seedProblems: true, latencyMs });
  await waitFor(() => expect(services.checks.state.get().status).toBe('done'));
  location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=${mode}`;
  render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <Routes />
    </ServicesProvider>,
  );
  if (mode === 'read') await screen.findByRole('heading', { level: 1, name: 'Deploy to production' });
  return services;
}

const problem = (services: MockAppServices, rule: string, nth = 0): ProblemView => {
  const p = services.checks
    .forPage(DEPLOY)
    .get()
    .filter((q) => q.rule === rule)[nth];
  expect(p, `${rule} #${nth}`).toBeDefined();
  return p!;
};

/** The text of the one range highlighted under `name`. */
const highlighted = (registry: Map<string, FakeHighlight>, name: string) => registry.get(name)?.ranges.map((r) => r.toString());

describe('Read mode: go to problem (FR-CHECK-06, FR-CHECK-07)', { timeout: 20_000 }, () => {
  let registry: Map<string, FakeHighlight>;
  let scrolled: Element[];
  beforeEach(() => {
    useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null });
    useRevealStore.setState({ request: null });
    resetProblemsPanelStore();
    registry = installHighlights();
    scrolled = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
  });
  afterEach(() => {
    cleanup();
    removeHighlights();
  });

  it('highlights the words of the problem by severity, scrolls to them and announces the problem', async () => {
    expect(supportsHighlights()).toBe(true);
    const services = await setup();
    const broken = problem(services, 'link/broken-internal');
    act(() => revealProblem(broken));
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.error)).toEqual(['hotfix process']));
    expect(useRevealStore.getState().request).toBeNull();
    expect(scrolled.some((el) => el.textContent === 'hotfix process')).toBe(true);
    expect(screen.getByTestId('read-announcer').textContent).toBe(`Error: ${broken.message}`);

    // The next problem replaces it (one highlight at a time).
    const pipline = problem(services, 'spelling/misspelled');
    act(() => revealProblem(pipline));
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['pipline']));
    expect(registry.has(PROBLEM_HIGHLIGHTS.error)).toBe(false);
    expect(screen.getByTestId('read-announcer').textContent).toBe(`Warning: ${pipline.message}`);

    const twice = problem(services, 'spelling/repeated-word');
    act(() => revealProblem(twice));
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['the the']));
  });

  it('finds the right one of several equal words, in the right block', async () => {
    const services = await setup();
    for (const nth of [0, 1, 2]) {
      const github = problem(services, 'terms/glossary', nth);
      act(() => revealProblem(github));
      await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['Github']));
      const range = registry.get(PROBLEM_HIGHLIGHTS.warning)!.ranges[0]!;
      const block = (range.startContainer.parentElement!.closest('[data-src-from]') as HTMLElement).dataset;
      expect(Number(block['srcFrom'])).toBeLessThanOrEqual(github.from);
      expect(Number(block['srcTo'])).toBeGreaterThanOrEqual(github.to);
    }
  });

  it('the same problem pressed again is revealed again (nonce)', async () => {
    const services = await setup();
    const pipline = problem(services, 'spelling/misspelled');
    act(() => revealProblem(pipline));
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['pipline']));
    registry.clear();
    scrolled = [];
    act(() => revealProblem(pipline));
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['pipline']));
    expect(scrolled.length).toBeGreaterThan(0);
  });

  it('outlines an image without alt text, and the block where the API is missing; outlines go away', async () => {
    const services = await setup();
    const image = problem(services, 'a11y/image-alt');
    act(() => revealProblem(image));
    await waitFor(() => expect(document.querySelector('img.ge-read-reveal.ge-read-reveal--warning')).not.toBeNull());
    expect(document.querySelector('img.ge-read-reveal')!.getAttribute('data-asset-path')).toBe('docs/guides/deploy.assets/pipeline.png');

    removeHighlights();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const broken = problem(services, 'link/broken-internal');
      act(() => revealProblem(broken));
      // The previous outline is cleared by the next reveal; this one outlines the words' element.
      await waitFor(() => expect(document.querySelector('a.ge-read-reveal--error')?.textContent).toBe('hotfix process'));
      expect(document.querySelectorAll('.ge-read-reveal')).toHaveLength(1);
      act(() => void vi.advanceTimersByTime(OUTLINE_MS + 10));
      expect(document.querySelector('.ge-read-reveal')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an outdated problem opens the page at the top with a note, in Read and in Edit', async () => {
    const user = userEvent.setup();
    const services = await setup('edit');
    let editor: EditorController | null = null;
    await waitFor(() => {
      editor = activePageEditor();
      expect(editor).not.toBeNull();
    });
    const pipline = problem(services, 'spelling/misspelled');
    act(() => editor!.document.apply([{ from: pipline.from, to: pipline.to, insert: 'pipeline' }], { userEvent: 'input.type' }));
    await waitFor(() => expect(problem(services, 'spelling/misspelled').status).toBe('outdated'));
    act(() => editor!.setPosition({ selection: { anchor: 900, head: 900 } }));

    act(() => revealProblem(problem(services, 'spelling/misspelled')));
    const note = await screen.findByText('This problem’s text changed since the last run.');
    // Offset 0 is in the front matter: WYSIWYG puts the caret on the first text, the title.
    const title = editor!.document.text.indexOf('# Deploy to production') + 2;
    await waitFor(() => expect(editor!.document.selection).toEqual({ anchor: title, head: title }));
    expect(useRevealStore.getState().request).toBeNull();
    expect(editor!.problems.state.get().activeId).toBeNull();

    // "Run checks again" checks this page (not the last run's scope, which may be another page): the outdated problem
    // goes, and so does the note once that run is done.
    const run = vi.spyOn(services.checks, 'run');
    const rerun = vi.spyOn(services.checks, 'rerun');
    await user.click(within(note.closest('.ge-banner-bar') as HTMLElement).getByRole('button', { name: 'Run checks again' }));
    expect(run).toHaveBeenCalledWith({ kind: 'page', path: DEPLOY });
    expect(rerun).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('This problem’s text changed since the last run.')).toBeNull());
    expect(services.checks.state.get()).toMatchObject({ status: 'done', lastRun: { scope: { kind: 'page', path: DEPLOY } } });
    expect(
      services.checks
        .forPage(DEPLOY)
        .get()
        .some((p) => p.status === 'outdated'),
    ).toBe(false);
    // The note can be hidden.
    act(() => revealProblem({ ...pipline, status: 'outdated' }));
    const again = await screen.findByText('This problem’s text changed since the last run.');
    await user.click(within(again.closest('.ge-banner-bar') as HTMLElement).getByRole('button', { name: 'Hide this note' }));
    expect(screen.queryByText('This problem’s text changed since the last run.')).toBeNull();

    // In Read (the edits are written first, D-36) the same.
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Read' }));
    await screen.findByTestId('screen-page-read');
    const scroller = await screen.findByTestId('read-scroller');
    scroller.scrollTop = 500;
    const outdated = services.checks
      .forPage(DEPLOY)
      .get()
      .find((p) => p.status === 'outdated');
    act(() => revealProblem(outdated ?? { ...pipline, status: 'outdated' }));
    expect(await screen.findByText('This problem’s text changed since the last run.')).toBeTruthy();
    await waitFor(() => expect(scroller.scrollTop).toBe(0));
    // Another, placeable problem of the page hides the note again.
    act(() => revealProblem(problem(services, 'link/broken-internal')));
    await waitFor(() => expect(screen.queryByText('This problem’s text changed since the last run.')).toBeNull());
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.error)).toEqual(['hotfix process']));
  });

  it('a fix applied from the panel after editing shows in Read once it is written (D-36)', async () => {
    const services = await setup('edit');
    let editor: EditorController | null = null;
    await waitFor(() => {
      editor = activePageEditor();
      expect(editor).not.toBeNull();
    });
    const user = userEvent.setup();
    const at = editor!.document.text.indexOf('Every tag');
    act(() => editor!.document.apply([{ from: at, to: at, insert: 'Note: ' }], { userEvent: 'input.type' }));
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Read' }));
    await screen.findByTestId('screen-page-read');
    await screen.findByText(/Note: Every tag runs through the same pipline/);
    const pipline = problem(services, 'spelling/misspelled');
    await act(() => services.checks.applyFix(pipline.id, 0));
    expect(await screen.findByText(/Note: Every tag runs through the same pipeline\./)).toBeTruthy();
  });

  it('F8 and Shift+F8 walk the problems of the page from the top of the view', async () => {
    const services = await setup();
    const press = (shiftKey = false) =>
      act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', code: 'F8', shiftKey, bubbles: true, cancelable: true }));
      });
    press();
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.error)).toEqual(['hotfix process']));
    expect(screen.getByTestId('read-announcer').textContent).toBe(`Error: ${problem(services, 'link/broken-internal').message}`);
    // The Problems panel's selection follows (its row is selected and scrolled into view when the panel shows).
    expect(useProblemsPanelStore.getState()).toMatchObject({
      selectedId: problem(services, 'link/broken-internal').id,
      focusKey: `problem:${problem(services, 'link/broken-internal').id}`,
    });
    press();
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['pipline']));
    expect(useProblemsPanelStore.getState().selectedId).toBe(problem(services, 'spelling/misspelled').id);
    press();
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['Github']));
    press(true);
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.warning)).toEqual(['pipline']));
    press(true);
    press(true);
    // Wrapped around to the last problem: the third "Github".
    await waitFor(() => {
      const range = registry.get(PROBLEM_HIGHLIGHTS.warning)?.ranges[0];
      expect(range?.toString()).toBe('Github');
      const block = (range!.startContainer.parentElement!.closest('[data-src-from]') as HTMLElement).dataset;
      expect(Number(block['srcTo'])).toBeGreaterThanOrEqual(problem(services, 'terms/glossary', 2).to);
    });
    expect(registry.has(PROBLEM_HIGHLIGHTS.error)).toBe(false);
  });

  // FR-GIT-03, FR-GIT-07: Read showed the region between git's markers as Markdown (`=======` made the line above it a
  // heading); it shows its lines, so the problem's line is one of them.
  it("shows a region between git's markers as its lines and highlights the conflict's opening marker line", async () => {
    const services = await setup();
    const conflict = services.checks
      .forPage(ROLLBACK)
      .get()
      .find((p) => p.rule === 'safety/conflict-marker')!;
    act(() => revealProblem(conflict));
    await waitFor(() => expect(highlighted(registry, PROBLEM_HIGHLIGHTS.error)).toEqual(['<<<<<<< HEAD']));
    const region = screen.getByRole('group', { name: "Both versions, between git's marker lines" });
    expect(within(region).getByRole('group', { name: 'First version' }).textContent).toBe(
      'Push the previous tag again with `git push origin v2.13.2 --force-with-lease`.',
    );
    expect(within(region).getByRole('group', { name: 'Second version' }).textContent).toBe('Redeploy the previous tag from the release dashboard.');
    expect(region.textContent).toContain('Then press Mark resolved in Changes.');
    expect(screen.queryByRole('heading', { name: /previous tag/ })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'After the rollback' })).toBeTruthy();
  });

  it('a page-level problem shows the page top, without a highlight', async () => {
    await setup();
    const scroller = screen.getByTestId('read-scroller');
    scroller.scrollTop = 400;
    act(() => revealProblem({ id: 'page-level', page: DEPLOY, from: 0, to: 0, status: 'open' }));
    await waitFor(() => expect(useRevealStore.getState().request).toBeNull());
    expect(scroller.scrollTop).toBe(0);
    expect(registry.size).toBe(0);
    expect(document.querySelector('.ge-read-reveal')).toBeNull();
  });

  it('a request whose page is left before it was revealed is dropped: a later visit reveals nothing', async () => {
    const services = await setup('read', 120);
    const conflict = services.checks
      .forPage(ROLLBACK)
      .get()
      .find((p) => p.rule === 'safety/conflict-marker')!;
    expect(conflict).toBeDefined();
    // The panel opens the problem; before its page has loaded, the user opens another page.
    act(() => revealProblem(conflict));
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: ROLLBACK }));
    act(() => navigate({ screen: 'page', path: CLI }));
    await screen.findByRole('heading', { level: 1, name: 'CLI reference' });
    expect(useRevealStore.getState().request).toBeNull();
    // Regression: a plain visit of the page later highlighted and announced the old problem.
    act(() => navigate({ screen: 'page', path: ROLLBACK }));
    await screen.findByRole('heading', { level: 1, name: 'Roll back a release' });
    await new Promise((r) => setTimeout(r, 400));
    expect(registry.size).toBe(0);
    expect(screen.getByTestId('read-announcer').textContent).toBe('');
  });

  it('a request for a page that cannot be opened is dropped', async () => {
    const services = await setup();
    const broken = problem(services, 'link/broken-internal');
    act(() => revealProblem({ ...broken, page: 'docs/guides/missing.md' }));
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: 'docs/guides/missing.md' }));
    expect(await screen.findByRole('heading', { name: 'This page does not exist' })).toBeTruthy();
    await waitFor(() => expect(useRevealStore.getState().request).toBeNull());
  });
});

describe('readReveal helpers', () => {
  it('reads the words a Markdown snippet shows, and its images and links', () => {
    expect(visibleParts('[hotfix process](hotfix.md)')).toEqual({ text: 'hotfix process', images: [], links: ['hotfix.md'] });
    expect(visibleParts('![](deploy.assets/pipeline.png)')).toEqual({ text: '', images: ['deploy.assets/pipeline.png'], links: [] });
    expect(visibleParts('### Install').text).toBe('Install');
    expect(visibleParts('**Haus**tür').text).toBe('Haustür');
    expect(visibleParts('the\nthe').text).toBe('the the');
    expect(visibleParts('`acme deploy`').text).toBe('acme deploy');
  });

  it('finds words across inline elements and line breaks, picking the occurrence by context and position', () => {
    const root = document.createElement('div');
    root.dataset['srcFrom'] = '0';
    root.dataset['srcTo'] = '120';
    root.innerHTML =
      '<p>We use <strong>Haus</strong>tür and the\n  door. <button>Copy</button>Then the door, and the end.</p><svg aria-hidden="true"><text>the</text></svg>';
    const at = (exact: string, prefix = '', suffix = '', from = 0) =>
      findTextRange(root, { nonce: 1, from, to: from + exact.length, severity: 'warning', quote: { prefix, exact, suffix } });
    expect(at('**Haus**tür')?.toString()).toBe('Haustür');
    expect(at('the door', 'and ', '.')?.toString()).toBe('the\n  door');
    // Two "the door": the context tells them apart.
    const second = at('the door', 'Then ', ', and');
    expect(second?.toString()).toBe('the door');
    expect(second?.startContainer.textContent).toContain('Then the door');
    // "the" four times in the text (not the button's or the icon's): context, then the offset's position.
    expect(at('the', 'and ', ' end')?.startContainer.textContent).toContain('the end');
    expect(at('the', '', '', 119)?.startContainer.textContent).toContain('the end');
    expect(at('Copy')).toBeNull();
    expect(at('nowhere')).toBeNull();
  });
});
