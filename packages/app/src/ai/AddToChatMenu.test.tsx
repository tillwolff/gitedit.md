import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import { AddToChatMenu } from './AddToChatMenu';
import { useAiUiStore } from './store';

/**
 * The page's right-click menu on a selection (FR-AI-44): "Add to chat" in Read, Edit and Source puts the selection into
 * the chat as a tag and opens it; nothing selected leaves the right-click alone; no AI entry while AI is off (FR-AI-09).
 */
const DEPLOY = 'docs/guides/deploy.md';
let services: MockAppServices | null = null;

afterEach(() => {
  cleanup();
  services?.dispose();
  services = null;
  document.getSelection()?.removeAllRanges();
  useAiUiStore.setState({ chatOpen: false });
});

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await act(() => new Promise((r) => setTimeout(r, 5)));
  expect(done()).toBe(true);
}

/** The Read page with one rendered paragraph that carries the Markdown offsets of `sentence`. */
async function readPage(ai: 'edit' | 'off', editorSelection: { anchor: number; head: number } | null = null) {
  services = createMockServices({ startWithRepository: true, latencyMs: 0, ...(ai === 'edit' ? { ai: { key: true, chat: 'edit' } } : {}) });
  const s = services;
  if (ai === 'edit') await until(() => s.ai.availability.get().chat === 'ready');
  const text = await s.pages.markdown(DEPLOY);
  const sentence = 'This guide walks through';
  const from = text.indexOf(sentence);
  render(
    <ServicesProvider services={s}>
      <div data-testid="screen-page-read">
        <div className="ge-pagescreen__body">
          <article className="ge-read__article">
            <p data-src-from={from} data-src-to={from + sentence.length}>
              {sentence}
            </p>
          </article>
          <p data-testid="outside">Not the page</p>
        </div>
      </div>
      <AddToChatMenu path={DEPLOY} editorSelection={() => editorSelection} />
    </ServicesProvider>,
  );
  return { s, text, from, sentence };
}

function selectWords(el: Element, start: number, end: number) {
  const node = el.firstChild as Text;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
}

describe('AddToChatMenu (FR-AI-44)', () => {
  it('adds the Read selection as its Markdown range and opens the chat', async () => {
    const { s, text, from } = await readPage('edit');
    const p = document.querySelector('.ge-read__article p')!;
    selectWords(p, 5, 16);
    fireEvent.contextMenu(p, { clientX: 40, clientY: 40 });
    const item = await screen.findByRole('menuitem', { name: 'Add to chat' });
    expect(screen.getByRole('menuitem', { name: /Copy/ })).toBeTruthy();
    await act(async () => fireEvent.click(item));
    await until(() => s.ai.context.get().some((c) => c.kind === 'added'));
    const added = s.ai.context.get().find((c) => c.kind === 'added')!;
    const line = text.slice(0, from).split('\n').length;
    expect(added.label).toBe(`deploy.md:${line}`);
    expect(added.preview).toBe('guide walks');
    expect(useAiUiStore.getState().chatOpen).toBe(true);
  });

  it('leaves a right-click without a selection, or outside the page text, alone', async () => {
    await readPage('edit');
    const p = document.querySelector('.ge-read__article p')!;
    const ev = fireEvent.contextMenu(p);
    expect(ev).toBe(true);
    selectWords(screen.getByTestId('outside'), 0, 3);
    expect(fireEvent.contextMenu(screen.getByTestId('outside'))).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('offers only Copy while AI is off', async () => {
    await readPage('off');
    const p = document.querySelector('.ge-read__article p')!;
    selectWords(p, 0, 4);
    fireEvent.contextMenu(p);
    expect(await screen.findByRole('menuitem', { name: /Copy/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Add to chat' })).toBeNull();
  });
});
