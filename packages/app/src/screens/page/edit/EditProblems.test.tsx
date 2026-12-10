import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { EditorController } from '@gitedit/editor';
import { ServicesProvider } from '../../../services/context';
import { createMockServices, type MockAppServices } from '../../../services/mock/index';
import type { ProblemView } from '../../../services/types';
import { navigate, parseLocation, useLocation } from '../../../router';
import { useUiStore } from '../../../store';
import { CommandLayer } from '../../../shell/CommandLayer';
import { OverlayHost } from '../../../overlays/OverlayHost';
import { StructureHost } from '../../../dialogs/structure/StructureHost';
import { structureToasts } from '../../../dialogs/structure/flow';
import { revealProblem, useRevealStore } from '../../../checks/reveal';
import { resetProblemsPanelStore, useProblemsPanelStore } from '../../../checks/panel/store';
import { PageScreen } from '../PageScreen';
import { activePageEditor } from './sharedEditor';

/**
 * Checks problems in the Edit and Source views (FR-CHECK-03, 06, 07, 08; D-33) against the mock services with the
 * Problems board seeded (`seedProblems`): underlines, "go to problem", the problem card's fixes (exactly once, one undo
 * step, through the Checks service) and actions, and the browser's own spellchecker.
 */

const DEPLOY = 'docs/guides/deploy.md';

function Routes() {
  const { route } = useLocation();
  if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
  return <div data-testid={`screen-${route.screen}`} />;
}

async function setup(o: { mode?: 'edit' | 'source'; seed?: boolean; latencyMs?: number } = {}) {
  const services = createMockServices({ startWithRepository: true, seedProblems: o.seed ?? true, latencyMs: o.latencyMs ?? 0 });
  const seeded = o.seed ?? true;
  await waitFor(() => expect(services.checks.state.get().status).toBe(seeded ? 'done' : 'none'));
  location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=${o.mode ?? 'edit'}`;
  render(
    <ServicesProvider services={services}>
      <CommandLayer />
      <Routes />
      <OverlayHost />
      <StructureHost />
    </ServicesProvider>,
  );
  const editor = await editorReady();
  return { services, editor };
}

async function editorReady(): Promise<EditorController> {
  let ctl: EditorController | null = null;
  await waitFor(() => {
    ctl = activePageEditor();
    expect(ctl).not.toBeNull();
  });
  return ctl!;
}

/** The deploy page's problems as the service lists them now. */
const listed = (services: MockAppServices) => services.checks.forPage(DEPLOY).get();
const problem = (services: MockAppServices, rule: string, nth = 0): ProblemView => {
  const p = listed(services).filter((q) => q.rule === rule)[nth];
  expect(p, `${rule} #${nth}`).toBeDefined();
  return p!;
};
/** Problems the editor shows: open ones with a range. */
const underlined = (services: MockAppServices) => listed(services).filter((p) => p.status === 'open' && p.to > p.from);
const card = () => screen.getByRole('dialog', { name: 'Problem' });

/**
 * happy-dom has no layout: gives the Problems panel's list viewport a size so its virtualized rows render. Returns the
 * function that undoes it.
 */
function sizeProblemsList(): () => void {
  const props = ['offsetHeight', 'offsetWidth'] as const;
  const saved = props.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
  props.forEach((p, i) => {
    const inherited = saved[i]?.get;
    Object.defineProperty(HTMLElement.prototype, p, {
      configurable: true,
      get: function (this: HTMLElement) {
        if (this.classList?.contains('ge-problems__scroll')) return p === 'offsetHeight' ? 600 : 1160;
        return inherited ? (inherited.call(this) as number) : 0;
      },
    });
  });
  return () =>
    props.forEach((p, i) => {
      const d = saved[i];
      if (d) Object.defineProperty(HTMLElement.prototype, p, d);
      else Reflect.deleteProperty(HTMLElement.prototype, p);
    });
}
const cardFixes = () => within(card()).getByRole('group', { name: 'Fixes' }).querySelectorAll('button');
const cardActions = () => Array.from(within(card()).getByRole('group', { name: 'More actions' }).querySelectorAll('button')).map((b) => b.textContent);

describe('Checks problems in the editor (FR-CHECK-06..08)', { timeout: 20_000 }, () => {
  beforeEach(() => {
    useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null });
    useRevealStore.setState({ request: null });
    resetProblemsPanelStore();
    for (const t of structureToasts.visibleToasts) structureToasts.close(t.key);
  });
  afterEach(() => cleanup());

  it('underlines every open problem of the page in WYSIWYG, then in Source, by severity', async () => {
    const { services, editor } = await setup();
    const shown = underlined(services);
    expect(shown.map((p) => p.rule)).toEqual([
      'link/broken-internal',
      'spelling/misspelled',
      'terms/glossary',
      'spelling/repeated-word',
      'a11y/image-alt',
      'terms/glossary',
      'terms/glossary',
    ]);
    await waitFor(() => expect(editor.problems.state.get().count).toBe(shown.length));
    const ids = (root: ParentNode) => new Set(Array.from(root.querySelectorAll('[data-problem]')).map((el) => el.getAttribute('data-problem')));
    const prose = screen.getByRole('textbox', { name: 'Page editor' });
    await waitFor(() => expect(ids(prose)).toEqual(new Set(shown.map((p) => p.id))));
    const broken = problem(services, 'link/broken-internal');
    expect(prose.querySelector(`[data-problem="${broken.id}"]`)!.className).toContain('ge-ed-problem--error');
    const pipline = problem(services, 'spelling/misspelled');
    const word = prose.querySelector(`[data-problem="${pipline.id}"]`)!;
    expect(word.textContent).toBe('pipline');
    expect(word.className).toContain('ge-ed-problem--warning');

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', code: 'Slash', ctrlKey: true, bubbles: true }));
    });
    await screen.findByTestId('page-source-view');
    const source = await editorReady();
    expect(source).toBe(editor);
    const content = screen.getByRole('textbox', { name: 'Markdown source' });
    // CodeMirror draws only the lines in (its idea of) the viewport: the first problems, none that is not listed.
    await waitFor(() => expect([...ids(content)]).toEqual(expect.arrayContaining(shown.slice(0, 4).map((p) => p.id))));
    for (const id of ids(content)) expect(shown.some((p) => p.id === id)).toBe(true);
    expect(source.problems.state.get().count).toBe(shown.length);
    expect(content.querySelector(`[data-problem="${pipline.id}"]`)!.textContent).toBe('pipline');
  });

  it('a page-level problem is not underlined, and outdated problems leave the editor', async () => {
    const { services, editor } = await setup();
    await waitFor(() => expect(editor.problems.state.get().count).toBe(7));
    // Delete "pipline": the editor drops its underline at once, the service marks it outdated.
    const pipline = problem(services, 'spelling/misspelled');
    act(() => editor.document.apply([{ from: pipline.from, to: pipline.to, insert: 'pipeline' }], { userEvent: 'input.type' }));
    await waitFor(() => expect(listed(services).find((p) => p.id === pipline.id)?.status).toBe('outdated'));
    await waitFor(() => expect(editor.problems.state.get().count).toBe(6));
    expect(document.querySelector(`[data-problem="${pipline.id}"]`)).toBeNull();
    // The list follows the typing: the other problems are still underlined on their words.
    const github = problem(services, 'terms/glossary');
    expect(document.querySelector(`[data-problem="${github.id}"]`)!.textContent).toBe('Github');
  });

  it('"go to problem" selects the range, opens the card and is repeatable (FR-CHECK-06)', async () => {
    const { services, editor } = await setup();
    const pipline = problem(services, 'spelling/misspelled');
    act(() => revealProblem(pipline));
    await waitFor(() => expect(editor.problems.state.get().activeId).toBe(pipline.id));
    expect(editor.document.selection).toEqual({ anchor: pipline.from, head: pipline.to });
    expect(useRevealStore.getState().request).toBeNull();
    expect(within(card()).getByText('Possible misspelling: “pipline” (English)')).toBeTruthy();
    expect(within(card()).getByText('spelling/misspelled')).toBeTruthy();
    // Up to three suggestions, then "More suggestions…" next to the dictionary actions.
    expect(Array.from(cardFixes()).map((b) => b.textContent)).toEqual(['pipeline', 'piping', 'pipelines']);
    expect(cardActions()).toEqual(['More suggestions…', 'Add to project dictionary', 'Add to my dictionary', 'Ignore once']);

    // Elsewhere, then the same problem again: revealed again.
    act(() => editor.setPosition({ selection: { anchor: 0, head: 0 } }));
    await waitFor(() => expect(editor.problems.state.get().activeId).toBeNull());
    act(() => revealProblem(pipline));
    await waitFor(() => expect(editor.problems.state.get().activeId).toBe(pipline.id));
    expect(editor.document.selection).toEqual({ anchor: pipline.from, head: pipline.to });

    // Another problem: the card follows.
    const broken = problem(services, 'link/broken-internal');
    act(() => revealProblem(broken));
    await waitFor(() => expect(editor.problems.state.get().activeId).toBe(broken.id));
    expect(within(card()).getByText('error' === broken.severity ? 'Error' : 'Warning')).toBeTruthy();
    expect(Array.from(cardFixes()).map((b) => b.textContent)).toEqual(['Change to docs/runbooks/hotfix.md', 'Remove link']);
    expect(cardActions()).toEqual(['Ignore once', 'Ignore rule on this page', 'Turn rule off for the repository']);
  });

  it('reveals a problem of a page that is not open yet, once its editor is there', async () => {
    const { services, editor } = await setup();
    const github = problem(services, 'terms/glossary', 1);
    // A problem of this page asked for before the editor existed (the panel navigates first): kept until it is used.
    cleanup();
    useRevealStore.setState({ request: null });
    act(() => revealProblem(github, { openCard: false }));
    expect(useRevealStore.getState().request?.problemId).toBe(github.id);
    render(
      <ServicesProvider services={services}>
        <Routes />
      </ServicesProvider>,
    );
    const again = await editorReady();
    expect(again).not.toBe(editor);
    await waitFor(() => expect(again.document.selection).toEqual({ anchor: github.from, head: github.to }));
    expect(again.problems.state.get().activeId).toBe(github.id);
    expect(screen.queryByRole('dialog', { name: 'Problem' })).toBeNull();
    expect(useRevealStore.getState().request).toBeNull();
  });

  it('a request whose page is left before its editor was there is dropped: a later visit opens no card', async () => {
    const { services } = await setup({ latencyMs: 120 });
    const rollback = 'docs/guides/rollback.md';
    const conflict = services.checks
      .forPage(rollback)
      .get()
      .find((p) => p.rule === 'safety/conflict-marker')!;
    expect(conflict).toBeDefined();
    act(() => revealProblem(conflict));
    await waitFor(() => expect(parseLocation(location.hash).route).toMatchObject({ screen: 'page', path: rollback }));
    act(() => navigate({ screen: 'page', path: 'docs/reference/cli.md' }));
    await waitFor(() => expect(activePageEditor()?.document.text ?? '').toContain('# CLI reference'));
    expect(useRevealStore.getState().request).toBeNull();
    // Regression: a plain visit of the page later opened the problem card and selected its range.
    act(() => navigate({ screen: 'page', path: rollback }));
    await waitFor(() => expect(activePageEditor()?.document.text ?? '').toContain('# Roll back a release'));
    const ed = activePageEditor()!;
    await new Promise((r) => setTimeout(r, 400));
    expect(ed.problems.state.get().activeId).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Problem' })).toBeNull();
    expect(ed.document.selection).not.toEqual({ anchor: conflict.from, head: conflict.to });
  });

  it('a fix from the card applies once through the Checks service, as one undo step (FR-CHECK-08)', async () => {
    const user = userEvent.setup();
    const { services, editor } = await setup();
    const original = editor.document.text;
    const applyFix = vi.spyOn(services.checks, 'applyFix');
    const github = problem(services, 'terms/glossary');
    act(() => revealProblem(github));
    await waitFor(() => expect(cardFixes()[0]?.textContent).toBe('Change to GitHub'));
    await user.click(cardFixes()[0]!);

    const fixed = original.slice(0, github.from) + 'GitHub' + original.slice(github.to);
    await waitFor(() => expect(editor.document.text).toBe(fixed));
    expect(applyFix).toHaveBeenCalledTimes(1);
    expect(applyFix).toHaveBeenCalledWith(github.id, 0);
    // The list knows: the problem is gone, the page is not out of date, the others moved along.
    await waitFor(() => expect(listed(services).some((p) => p.id === github.id)).toBe(false));
    expect(services.checks.state.get().stale).toBe(false);
    await waitFor(() => expect(editor.problems.state.get().count).toBe(6));
    expect(document.querySelector(`[data-problem="${github.id}"]`)).toBeNull();
    const next = problem(services, 'terms/glossary');
    expect(editor.document.text.slice(next.from, next.to)).toBe('Github');
    // The caret was at the problem: it ends after the fixed word.
    expect(editor.document.selection.head).toBe(github.from + 'GitHub'.length);
    // Written like any edit (D-36).
    await waitFor(() => expect(services.mock.pageText(DEPLOY)).toBe(fixed), { timeout: 3000 });

    // One undo step brings back exactly the original text; redo applies it again.
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(original);
    act(() => void editor.exec({ type: 'redo' }));
    expect(editor.document.text).toBe(fixed);
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(original);
    expect(editor.document.canUndo).toBe(false);
  });

  it('in Source too, and typing right after a fix is its own undo step', async () => {
    const user = userEvent.setup();
    const { services, editor } = await setup({ mode: 'source' });
    expect(editor.mode).toBe('source');
    const original = editor.document.text;
    const twice = problem(services, 'spelling/repeated-word');
    act(() => revealProblem(twice));
    await waitFor(() => expect(cardFixes()[0]?.textContent).toBe('Remove the second “the”'));
    await user.click(cardFixes()[0]!);
    const fixed = original.slice(0, twice.from) + 'the' + original.slice(twice.to);
    await waitFor(() => expect(editor.document.text).toBe(fixed));
    act(() => editor.document.apply([{ from: twice.from + 3, to: twice.from + 3, insert: ' new' }], { userEvent: 'input.type' }));
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(fixed);
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(original);
  });

  it('a fix the service refuses while the text is unchanged is applied as the card asked, once', async () => {
    const user = userEvent.setup();
    const { services, editor } = await setup();
    const original = editor.document.text;
    services.mock.failNext('checks.applyFix', 'CONFLICT');
    const pipline = problem(services, 'spelling/misspelled');
    act(() => revealProblem(pipline));
    await waitFor(() => expect(cardFixes()[1]?.textContent).toBe('piping'));
    await user.click(cardFixes()[1]!);
    const fixed = original.slice(0, pipline.from) + 'piping' + original.slice(pipline.to);
    await waitFor(() => expect(editor.document.text).toBe(fixed));
    // The service did not apply it: the change reached it as an edit (the problem is outdated, the list stale).
    await waitFor(() => expect(services.checks.state.get().stale).toBe(true));
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(original);
    expect(screen.queryByText('Something went wrong')).toBeNull();
  });

  it('a fix the service refuses after the text changed is not applied, and says why', async () => {
    const user = userEvent.setup();
    const { services, editor } = await setup({ latencyMs: 40 });
    const original = editor.document.text;
    services.mock.failNext('checks.applyFix', 'CONFLICT', 'The text changed since the check, so this fix no longer applies. Run checks again.');
    const pipline = problem(services, 'spelling/misspelled');
    act(() => revealProblem(pipline));
    await waitFor(() => expect(cardFixes()[0]?.textContent).toBe('pipeline'));
    await user.click(cardFixes()[0]!);
    // Typing elsewhere while the service is busy.
    act(() => editor.document.apply([{ from: 0, to: 0, insert: '\n' }], { userEvent: 'input.type' }));
    expect(await screen.findByText('This fix no longer applies')).toBeTruthy();
    expect(screen.getByText('The text changed since the check, so this fix no longer applies. Run checks again.')).toBeTruthy();
    expect(editor.document.text).toBe(`\n${original}`);
  });

  it('card actions call the service: ignore, add a word, more suggestions, change all on the page', async () => {
    const user = userEvent.setup();
    const { services, editor } = await setup();
    const original = editor.document.text;
    const pipline = problem(services, 'spelling/misspelled');
    const suggestions = vi.spyOn(services.checks, 'suggestions');
    act(() => revealProblem(pipline));
    await user.click(await within(card()).findByRole('button', { name: 'More suggestions…' }));
    await waitFor(() => expect(suggestions).toHaveBeenCalledWith(pipline.id));
    // Every suggestion the service found, and no "More suggestions…" any more.
    await waitFor(() => expect(cardActions()).toEqual(['Add to project dictionary', 'Add to my dictionary', 'Ignore once']));
    expect(Array.from(cardFixes()).map((b) => b.textContent)).toEqual(
      listed(services)
        .find((p) => p.id === pipline.id)!
        .fixes.map((f) => f.label),
    );

    const addWord = vi.spyOn(services.checks, 'addWord');
    await user.click(within(card()).getByRole('button', { name: 'Add to project dictionary' }));
    await waitFor(() => expect(addWord).toHaveBeenCalledWith(pipline.id, 'project'));
    await waitFor(() => expect(listed(services).some((p) => p.rule === 'spelling/misspelled')).toBe(false));
    expect(services.mock.repoFile('.gitedit/dictionary.txt')).toContain('pipline');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Problem' })).toBeNull());

    const ignore = vi.spyOn(services.checks, 'ignore');
    const broken = problem(services, 'link/broken-internal');
    act(() => revealProblem(broken));
    await user.click(await within(card()).findByRole('button', { name: 'Ignore once' }));
    await waitFor(() => expect(ignore).toHaveBeenCalledWith(broken.id, 'once'));
    await waitFor(() => expect(listed(services).some((p) => p.id === broken.id)).toBe(false));
    expect(document.querySelector(`[data-problem="${broken.id}"]`)).toBeNull();

    const all = vi.spyOn(services.checks, 'applyAllOnPage');
    const github = problem(services, 'terms/glossary');
    act(() => revealProblem(github));
    await user.click(await within(card()).findByRole('button', { name: 'Change all 3 on this page' }));
    await waitFor(() => expect(all).toHaveBeenCalledWith(github.id));
    await waitFor(() => expect(editor.document.text).not.toContain('Github'));
    expect(editor.document.text).toBe(original.replaceAll('Github', 'GitHub'));
    expect(services.checks.state.get().stale).toBe(false);
    // One change, one undo step.
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(original);
  });

  it('an action the service refuses shows its error', async () => {
    const user = userEvent.setup();
    const { services } = await setup();
    services.mock.failNext('checks.ignore', 'NOT_FOUND', 'This problem is no longer in the list. Run checks again.');
    const broken = problem(services, 'link/broken-internal');
    act(() => revealProblem(broken));
    await user.click(await within(card()).findByRole('button', { name: 'Ignore rule on this page' }));
    expect(await screen.findByText('This problem is no longer in the list. Run checks again.')).toBeTruthy();
    expect(listed(services).some((p) => p.id === broken.id)).toBe(true);
  });

  it('a fix applied from the panel (the service) arrives in the open editor as one undo step', async () => {
    const { services, editor } = await setup();
    const original = editor.document.text;
    const twice = problem(services, 'spelling/repeated-word');
    await act(() => services.checks.applyFix(twice.id, 0));
    const fixed = original.slice(0, twice.from) + 'the' + original.slice(twice.to);
    expect(editor.document.text).toBe(fixed);
    await waitFor(() => expect(editor.problems.state.get().count).toBe(6));
    // Autofix of the rest (two glossary problems are left visible after the first one): one more step.
    const ids = listed(services)
      .filter((p) => p.fixes.some((f) => f.autofix))
      .map((p) => p.id);
    expect(ids).toHaveLength(3);
    await act(() => services.checks.autofix(ids));
    expect(editor.document.text).toBe(fixed.replaceAll('Github', 'GitHub'));
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(fixed);
    act(() => void editor.exec({ type: 'undo' }));
    expect(editor.document.text).toBe(original);
  });

  it('the browser spellchecker is on until this page was checked, and off while "Check spelling" is off (CONTRACTS 4.3)', async () => {
    const spell = () => screen.getByRole('textbox', { name: 'Page editor' }).getAttribute('spellcheck');
    const { services } = await setup({ seed: false });
    await waitFor(() => expect(spell()).toBe('true'));
    // Another page checked: this one has no results of ours, the browser's spellchecker stays.
    await act(() => services.checks.run({ kind: 'page', path: 'docs/guides/testing.md' }).result);
    expect(services.checks.state.get().status).toBe('done');
    expect(spell()).toBe('true');
    // This page: off once its results are there; Clear all does not bring it back (no flicker).
    const run = services.checks.run({ kind: 'page', path: DEPLOY });
    await act(() => run.result);
    expect(spell()).toBe('false');
    act(() => services.checks.clear());
    expect(spell()).toBe('false');
    // "Check spelling" off and on again: one switch for both.
    await act(() => services.settings.update({ spellcheck: { ...services.settings.value.get().spellcheck, enabled: false } }));
    expect(spell()).toBe('false');
    cleanup();

    const seeded = await setup();
    await waitFor(() => expect(spell()).toBe('false'));
    cleanup();
    void seeded;

    const off = createMockServices({ startWithRepository: true, latencyMs: 0 });
    await off.settings.update({ spellcheck: { ...off.settings.value.get().spellcheck, enabled: false } });
    location.hash = `#/page?path=${encodeURIComponent(DEPLOY)}&mode=edit`;
    render(
      <ServicesProvider services={off}>
        <Routes />
      </ServicesProvider>,
    );
    await editorReady();
    await waitFor(() => expect(spell()).toBe('false'));
    await act(() => off.settings.update({ spellcheck: { ...off.settings.value.get().spellcheck, enabled: true } }));
    await waitFor(() => expect(spell()).toBe('true'));
  });

  it('F8 and Shift+F8 work while the focus is outside the editor: the editor takes it and opens the card', async () => {
    const { services, editor } = await setup();
    const shown = underlined(services);
    act(() => editor.setPosition({ selection: { anchor: 0, head: 0 } }));
    const outside = document.createElement('button');
    document.body.append(outside);
    try {
      outside.focus();
      const press = (shiftKey = false) =>
        act(() => {
          outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', code: 'F8', shiftKey, bubbles: true, cancelable: true }));
        });
      press();
      await waitFor(() => expect(editor.problems.state.get().activeId).toBe(shown[0]!.id));
      // The broken link: WYSIWYG selects the words the link shows (inside the problem's Markdown range).
      const sel = editor.document.selection;
      expect(editor.document.text.slice(sel.anchor, sel.head)).toMatch(/^hotfix process/);
      expect(sel.anchor).toBeGreaterThanOrEqual(shown[0]!.from);
      expect(sel.head).toBeLessThanOrEqual(shown[0]!.to);
      expect(within(card()).getByText(shown[0]!.message)).toBeTruthy();
      expect(screen.getByRole('textbox', { name: 'Page editor' }).contains(document.activeElement)).toBe(true);
      outside.focus();
      press();
      await waitFor(() => expect(editor.problems.state.get().activeId).toBe(shown[1]!.id));
      outside.focus();
      press(true);
      await waitFor(() => expect(editor.problems.state.get().activeId).toBe(shown[0]!.id));
    } finally {
      outside.remove();
    }
  });

  it('the Problems panel selects the active problem of the editor: F8, Shift+F8, a reveal; a closed card keeps it', async () => {
    const restore = sizeProblemsList();
    onTestFinished(restore);
    const { services, editor } = await setup();
    await act(() => services.settings.update({ problemsPanel: { open: true, height: 280 } }));
    const panel = await screen.findByTestId('problems-panel');
    const selectedRows = () =>
      within(panel)
        .queryAllByRole('treeitem', { selected: true })
        .map((r) => r.getAttribute('data-problem-id'));
    const shown = underlined(services);
    act(() => editor.setPosition({ selection: { anchor: 0, head: 0 } }));
    expect(selectedRows()).toEqual([]);
    // F8 inside the editor (its own keymap), then from outside (the command).
    act(() => void editor.problems.next());
    await waitFor(() => expect(editor.problems.state.get().activeId).toBe(shown[0]!.id));
    await waitFor(() => expect(selectedRows()).toEqual([shown[0]!.id]));
    const row = within(panel).getAllByRole('treeitem', { selected: true })[0]!;
    expect(row.tabIndex).toBe(0);
    // F8 while the focus is in the panel's list: the command steps the editor.
    act(() => row.focus());
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', code: 'F8', bubbles: true, cancelable: true }));
    });
    await waitFor(() => expect(selectedRows()).toEqual([shown[1]!.id]));
    act(() => void editor.problems.previous());
    await waitFor(() => expect(selectedRows()).toEqual([shown[0]!.id]));
    // A reveal from elsewhere (the tree, a card on another view) moves it too.
    const glossary = problem(services, 'terms/glossary', 2);
    act(() => revealProblem(glossary));
    await waitFor(() => expect(editor.problems.state.get().activeId).toBe(glossary.id));
    expect(selectedRows()).toEqual([glossary.id]);
    // Escape closes the card: the editor has no active problem now, the panel keeps the last one.
    act(() => editor.focus());
    await userEvent.setup().keyboard('{Escape}');
    await waitFor(() => expect(editor.problems.state.get().activeId).toBeNull());
    expect(selectedRows()).toEqual([glossary.id]);
    expect(useProblemsPanelStore.getState().selectedId).toBe(glossary.id);
  });

  it('a fix applied from the panel while the page shows in Read is undone back in Edit', async () => {
    const user = userEvent.setup();
    const { services, editor } = await setup();
    const original = editor.document.text;
    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Read' }));
    await screen.findByTestId('screen-page-read');
    await waitFor(() => expect(activePageEditor()).toBeNull());
    const twice = problem(services, 'spelling/repeated-word');
    await act(() => services.checks.applyFix(twice.id, 0));
    const fixed = original.slice(0, twice.from) + 'the' + original.slice(twice.to);
    expect(services.checks.state.get().stale).toBe(false);
    expect(await screen.findByText(/and the release/)).toBeTruthy();

    await user.click(within(screen.getByRole('group', { name: 'View mode' })).getByRole('button', { name: 'Edit' }));
    const again = await editorReady();
    expect(again.document.text).toBe(fixed);
    act(() => void again.exec({ type: 'undo' }));
    expect(again.document.text).toBe(original);
    act(() => void again.exec({ type: 'redo' }));
    expect(again.document.text).toBe(fixed);
  });

  it('a page-level problem goes to the page top (nothing to underline)', async () => {
    const { services, editor } = await setup();
    act(() => editor.setPosition({ selection: { anchor: 900, head: 900 } }));
    act(() => revealProblem({ id: 'page-level', page: DEPLOY, from: 0, to: 0, status: 'open' }));
    await waitFor(() => expect(useRevealStore.getState().request).toBeNull());
    const title = editor.document.text.indexOf('# Deploy to production') + 2;
    await waitFor(() => expect(editor.document.selection).toEqual({ anchor: title, head: title }));
    expect(screen.queryByRole('dialog', { name: 'Problem' })).toBeNull();
    void services;
  });
});
