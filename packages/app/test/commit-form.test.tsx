import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, ValueStore } from '@gitedit/platform';
import { CommitForm } from '../src/screens/changes/CommitForm';
import { ServicesProvider } from '../src/services/context';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import type { ChangeMarksSummary, ChangesView } from '../src/services/types';

/**
 * The commit form's message (Changes.md §2.1 d; FR-GIT-02): prefilled from the commit template, which follows what is
 * staged. A template that changes while the user is in the message keeps out of their way.
 */
let services: MockAppServices | null = null;

afterEach(() => {
  cleanup();
  services?.dispose();
  services = null;
});

/** What the form reads of the Changes view: how many files are staged and unstaged. */
const changesWith = (staged: number): ChangesView =>
  ({
    groups: { staged: Array.from({ length: staged }, (_, i) => ({ path: `notes/file-${i}.txt`, status: 'M', isAsset: false })), unstaged: [], conflicted: [] },
  }) as unknown as ChangesView;

/** The form over mock services whose commit template is `template.current` (read on every `commitContext`). */
function mount(template: { current: string }) {
  services = createMockServices({ startWithRepository: true, latencyMs: 0 });
  const git = services.git;
  const original = git.commitContext.bind(git);
  vi.spyOn(git, 'commitContext').mockImplementation(async () => ({ ...(await original()), suggestedMessage: template.current }));
  const ui = (changes: ChangesView) => (
    <ServicesProvider services={services!}>
      <CommitForm changes={changes} />
    </ServicesProvider>
  );
  const view = render(ui(changesWith(2)));
  return { rerender: (changes: ChangesView) => view.rerender(ui(changes)) };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(done()).toBe(true);
}

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Commit message' });
const useTemplate = () => screen.queryByRole('button', { name: 'Use template' });

describe('commit message and the template (FR-GIT-02)', () => {
  it('a template that changes while the message is selected does not replace it: typing replaces the selection', async () => {
    const template = { current: 'docs: update Deploy to production' };
    const { rerender } = mount(template);
    await until(() => field().value === 'docs: update Deploy to production');
    // The user selects the prefilled message to type over it...
    field().focus();
    field().setSelectionRange(0, field().value.length);
    // ...as staging another file brings a new template (regression: it replaced the text and the selection with it,
    // so the typed message landed after the new template).
    template.current = 'docs: update Backend services and Deploy to production';
    rerender(changesWith(3));
    await until(() => useTemplate() !== null);
    expect(field().value).toBe('docs: update Deploy to production');
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, field().value.length]);
    await userEvent.keyboard('docs: e2e commit of the deploy guide');
    expect(field().value).toBe('docs: e2e commit of the deploy guide');
  });

  it('a message left as it was follows the template again; "Use template" takes the new one', async () => {
    const template = { current: 'docs: update Deploy to production' };
    const { rerender } = mount(template);
    await until(() => field().value === 'docs: update Deploy to production');
    // Clicked into and out again without a change: the box follows the template.
    field().focus();
    field().blur();
    template.current = 'docs: update Backend services and Deploy to production';
    rerender(changesWith(3));
    await until(() => field().value === 'docs: update Backend services and Deploy to production');
    expect(useTemplate()).toBeNull();

    // In the box, a new template waits behind "Use template".
    field().focus();
    template.current = 'docs: update Data model';
    rerender(changesWith(4));
    await until(() => useTemplate() !== null);
    expect(field().value).toBe('docs: update Backend services and Deploy to production');
    await userEvent.click(useTemplate()!);
    expect(field().value).toBe('docs: update Data model');
  });
});

describe('Suggest a commit message (FR-AI-31)', () => {
  it('Stop gives back the message the user had typed, not the part written so far', async () => {
    services = createMockServices({ startWithRepository: true, latencyMs: 0, ai: { key: true, chat: 'read' } });
    const s = services;
    vi.spyOn(s.ai, 'suggestCommitMessage').mockImplementation(
      (o) =>
        new Promise((_resolve, reject) => {
          o?.onText?.('docs: exp');
          o?.signal?.addEventListener('abort', () => reject(new GitEditError('CANCELLED', 'Stopped.')));
        }),
    );
    render(
      <ServicesProvider services={s}>
        <CommitForm changes={changesWith(2)} />
      </ServicesProvider>,
    );
    await until(() => s.ai.availability.get().chat === 'ready');
    await userEvent.clear(field());
    await userEvent.type(field(), 'docs: my own message');
    await userEvent.click(await screen.findByRole('button', { name: /Suggest/ }));
    await until(() => field().value === 'docs: exp');
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await until(() => field().value === 'docs: my own message');
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('an answer without text keeps the message the user had typed and says why', async () => {
    // Regression: the empty suggestion resolved '' and replaced the typed message with an empty field.
    services = createMockServices({ startWithRepository: true, latencyMs: 0, ai: { key: true, chat: 'read' } });
    const s = services;
    render(
      <ServicesProvider services={s}>
        <CommitForm changes={changesWith(2)} />
      </ServicesProvider>,
    );
    await until(() => s.ai.availability.get().chat === 'ready');
    await userEvent.clear(field());
    await userEvent.type(field(), 'docs: my own message');
    s.mock.ai.failNext('empty');
    await userEvent.click(await screen.findByRole('button', { name: /Suggest/ }));
    await screen.findByText(/answer had no text/);
    expect(field().value).toBe('docs: my own message');
  });
});

describe('the committed result', () => {
  it('shows "Hook output" only for hooks that printed something', async () => {
    const template = { current: 'docs: update Deploy to production' };
    mount(template);
    await until(() => field().value === 'docs: update Deploy to production');
    const outcome = { sha: 'de9b8b2aa', shortSha: 'de9b8b2', branch: 'docs/deploy-guide', files: 2, pushed: false };
    const commit = vi.spyOn(services!.git, 'commit');
    const fake = (hookOutput: { name: string; output: string }[]) =>
      ({
        id: 't',
        title: 'Commit',
        progress: { get: () => ({}), subscribe: () => () => {} },
        result: Promise.resolve({ ...outcome, hookOutput }),
        cancel: () => {},
      }) as never;
    const commitButton = () => screen.getByRole('button', { name: 'Commit 2 files' });
    commit.mockReturnValueOnce(fake([{ name: 'pre-commit', output: ' \n' }]));
    await userEvent.click(commitButton());
    await screen.findByTestId('commit-done');
    expect(screen.queryByText('Hook output')).toBeNull();

    await userEvent.type(field(), ' again');
    commit.mockReturnValueOnce(
      fake([
        { name: 'pre-commit', output: '' },
        { name: 'commit-msg', output: 'checked the message' },
      ]),
    );
    await userEvent.click(commitButton());
    await until(() => screen.queryByText('Hook output') !== null);
    expect([...document.querySelectorAll('.ge-chg-commit__output')].map((e) => e.textContent)).toEqual(['commit-msg: checked the message']);
  });
});

describe('the summary before a commit (F32, D-55)', () => {
  /** Changes with these pages staged (or unstaged when `staged` is false). */
  const changesOf = (paths: readonly string[], staged = true): ChangesView => {
    const rows = paths.map((path) => ({ path, status: 'M', isAsset: false }));
    return { groups: { staged: staged ? rows : [], unstaged: staged ? [] : rows, conflicted: [] } } as unknown as ChangesView;
  };

  /** The form over the mock with the Problems board's pages (a possible secret on the API keys page, conflict markers on Roll back). */
  function mountChecks(changes: ChangesView) {
    services = createMockServices({ startWithRepository: true, latencyMs: 0, seedProblems: true });
    const git = services.git;
    const original = git.commitContext.bind(git);
    vi.spyOn(git, 'commitContext').mockImplementation(async () => ({ ...(await original()), suggestedMessage: 'docs: keys' }));
    const ui = (c: ChangesView) => (
      <ServicesProvider services={services!}>
        <CommitForm changes={c} />
      </ServicesProvider>
    );
    const view = render(ui(changes));
    return { rerender: (c: ChangesView) => view.rerender(ui(c)) };
  }
  const summary = () => screen.queryByTestId('commit-checks')?.textContent ?? null;
  const fakeCommit = () =>
    ({
      id: 't',
      title: 'Commit',
      progress: { get: () => ({}), subscribe: () => () => {} },
      result: Promise.resolve({ sha: 'de9b8b2aa', shortSha: 'de9b8b2', branch: 'main', files: 1, pushed: false, hookOutput: [] }),
      cancel: () => {},
    }) as never;

  it('names what checks found in the pages about to be committed, and only warns', async () => {
    mountChecks(changesOf(['docs/reference/api-keys.md', 'docs/guides/rollback.md', 'notes/todo.txt']));
    const check = vi.spyOn(services!.checks, 'checkCommit');
    const listed = services!.checks.state.get();
    await until(() => summary()?.startsWith('Checks found') === true);
    expect(summary()).toBe('Checks found 1 possible secret, 1 unresolved conflict and 1 broken link in the pages you are committing.Show problems');
    // Staged files are checked as staged; only pages count (the text file is left to the service).
    expect(check.mock.calls[0]![0]).toEqual({ paths: ['docs/guides/rollback.md', 'docs/reference/api-keys.md', 'notes/todo.txt'], staged: true });
    // The panel's list stays as it was: the summary is no run.
    expect(services!.checks.state.get()).toBe(listed);

    const commit = vi.spyOn(services!.git, 'commit').mockReturnValue(fakeCommit());
    await userEvent.click(screen.getByRole('button', { name: 'Commit 3 files' }));
    await screen.findByTestId('commit-done');
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('"Show problems" checks the pages changed on this branch and opens the Problems panel', async () => {
    mountChecks(changesOf(['docs/reference/api-keys.md']));
    await until(() => summary()?.startsWith('Checks found') === true);
    const run = vi.spyOn(services!.checks, 'run');
    await userEvent.click(screen.getByRole('button', { name: 'Show problems' }));
    expect(run).toHaveBeenCalledWith({ kind: 'branch' });
    await until(() => services!.settings.value.get().problemsPanel.open);
  });

  it('says so when the pages have no problems, and says nothing when the commit takes no page', async () => {
    const { rerender } = mountChecks(changesOf(['docs/guides/einrichtung.md'], false));
    await until(() => summary() !== null && !summary()!.startsWith('Checking'));
    // Only an info problem there (its German dictionary is not installed in the mock): no errors or warnings.
    expect(summary()).toBe('Checks found no problems in the page you are committing.');
    rerender(changesOf(['notes/todo.txt']));
    await until(() => summary() === null);
  });

  it('a repository that blocks on safety problems disables Commit until they are fixed', async () => {
    const { rerender } = mountChecks(changesOf(['docs/reference/api-keys.md']));
    await services!.checks.setCommitBlock(true);
    expect(services!.checks.files.get()?.config.commitBlock).toEqual(['safety']);
    // checks.json changed: the Changes view follows (a new one), and the summary is checked again.
    rerender(changesOf(['docs/reference/api-keys.md']));
    const blocked = await screen.findByTestId('commit-checks-blocked');
    expect(blocked.textContent).toContain('Fix 1 possible secret before you commit');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Commit 1 file' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Commit & push' }).disabled).toBe(true);

    // Turned off again: the summary only warns, and Commit is back.
    await services!.checks.setCommitBlock(false);
    rerender(changesOf(['docs/reference/api-keys.md']));
    await until(() => summary()?.startsWith('Checks found 1 possible secret') === true);
    expect(screen.queryByTestId('commit-checks-blocked')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Commit 1 file' }).disabled).toBe(false);
  });

  it('Commit checks the files as they are now, also when the Changes view stayed the same; a blocking problem found then stops it', async () => {
    mountChecks(changesOf(['docs/guides/deploy.md']));
    await until(() => summary()?.startsWith('Checks found') === true);
    expect(summary()).not.toContain('secret');
    await services!.checks.setCommitBlock(true);
    // The page gets a secret on the same line counts: the Changes view does not change (same object), so no summary
    // check runs before Commit is pressed.
    const token = ['ghp', 'R8mQ2xT7vLk4Np9sWc3Yb6Hd1Fj5Gz0Ae2Ku'].join('_');
    services!.mock.simulateExternalChange('docs/guides/deploy.md', `# Deploy\n\nToken: ${token}\n`);
    const commit = vi.spyOn(services!.git, 'commit').mockReturnValue(fakeCommit());
    await userEvent.click(screen.getByRole('button', { name: 'Commit 1 file' }));
    const blocked = await screen.findByTestId('commit-checks-blocked');
    expect(blocked.textContent).toContain('Fix 1 possible secret before you commit');
    expect(commit).not.toHaveBeenCalled();
    expect(screen.queryByTestId('commit-done')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Commit 1 file' }).disabled).toBe(true);
  });

  it('a commit whose check is cancelled (the form goes away) does not happen; one whose check fails goes ahead', async () => {
    mountChecks(changesOf(['docs/guides/deploy.md']));
    await until(() => summary()?.startsWith('Checks found') === true);
    const commit = vi.spyOn(services!.git, 'commit').mockReturnValue(fakeCommit());
    // A check that only ends when it is cancelled.
    const check = vi
      .spyOn(services!.checks, 'checkCommit')
      .mockImplementation(
        (_request, signal) =>
          new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new GitEditError('CANCELLED', 'The checks were cancelled.')))),
      );
    await userEvent.click(screen.getByRole('button', { name: 'Commit 1 file' }));
    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /Checking pages/ })).toBeTruthy();
    cleanup();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(commit).not.toHaveBeenCalled();
    services!.dispose();
    services = null;

    // A check that fails does not hold the commit up (warn only).
    mountChecks(changesOf(['docs/guides/deploy.md']));
    const commit2 = vi.spyOn(services!.git, 'commit').mockReturnValue(fakeCommit());
    vi.spyOn(services!.checks, 'checkCommit').mockRejectedValue(new GitEditError('INTERNAL', 'The checks worker stopped.'));
    await until(() => summary()?.startsWith('The pages could not be checked') === true);
    await userEvent.click(screen.getByRole('button', { name: 'Commit 1 file' }));
    await screen.findByTestId('commit-done');
    expect(commit2).toHaveBeenCalledTimes(1);
  });
});

describe('Assisted-by for AI changes (FR-AI-45, D-59)', () => {
  const fakeCommit = () =>
    ({
      id: 't',
      title: 'Commit',
      progress: { get: () => ({}), subscribe: () => () => {} },
      result: Promise.resolve({ sha: 'de9b8b2aa', shortSha: 'de9b8b2', branch: 'main', files: 2, pushed: false, hookOutput: [] }),
      cancel: () => {},
    }) as never;
  const box = () => screen.queryByRole<HTMLInputElement>('checkbox', { name: /^Add Assisted-by/ });

  /** The form with `notes/file-0.txt` and `notes/file-1.txt` staged, the first changed by the chat and Claude Code. */
  async function mountWithMarks(assistedBy: boolean) {
    const template = { current: 'docs: update notes' };
    mount(template);
    const marks = new ValueStore<ChangeMarksSummary>(new Map([['notes/file-0.txt', { ai: 'Chat', ais: ['Chat'], external: false }]]));
    Object.defineProperty(services!.pages, 'changeMarks', { value: marks, configurable: true });
    await act(() => services!.settings.update({ ai: { ...services!.settings.value.get().ai, assistedBy } }));
    await until(() => field().value === 'docs: update notes');
    return marks;
  }

  it('is checked by default and adds a trailer per AI to the message; unchecked, the message stays as written', async () => {
    const marks = await mountWithMarks(true);
    await until(() => box() !== null);
    expect(box()!.checked).toBe(true);
    expect(screen.getByText('Add Assisted-by: GitEdit.md')).toBeTruthy();
    act(() => marks.set(new Map([...marks.get(), ['notes/file-1.txt', { ai: 'Claude Code', ais: ['Claude Code'], external: false }]])));
    await until(() => screen.queryByText('Add Assisted-by: GitEdit.md, Claude Code') !== null);

    const commit = vi.spyOn(services!.git, 'commit').mockReturnValue(fakeCommit());
    await userEvent.click(screen.getByRole('button', { name: 'Commit 2 files' }));
    await until(() => commit.mock.calls.length === 1);
    expect(commit.mock.calls[0]![0].message).toBe('docs: update notes\n\nAssisted-by: GitEdit.md\nAssisted-by: Claude Code');

    await screen.findByTestId('commit-done');
    await userEvent.click(box()!);
    expect(box()!.checked).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Commit 2 files' }));
    await until(() => commit.mock.calls.length === 2);
    expect(commit.mock.calls[1]![0].message).toBe('docs: update notes');
  });

  it('starts unchecked when Settings turned it off, and is not offered without AI changes', async () => {
    const marks = await mountWithMarks(false);
    await until(() => box() !== null);
    expect(box()!.checked).toBe(false);
    act(() => marks.set(new Map([['other.md', { ai: 'Chat', ais: ['Chat'], external: false }]])));
    await until(() => box() === null);
  });
});
