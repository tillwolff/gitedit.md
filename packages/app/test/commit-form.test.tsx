import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { CommitForm } from '../src/screens/changes/CommitForm';
import { ServicesProvider } from '../src/services/context';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import type { ChangesView } from '../src/services/types';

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
  ({ groups: { staged: Array.from({ length: staged }), unstaged: [], conflicted: [] } }) as unknown as ChangesView;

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
