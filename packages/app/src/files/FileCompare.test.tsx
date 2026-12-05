import { cleanup, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { ChangesScreen } from '../screens/changes/ChangesScreen';

vi.setConfig({ testTimeout: 20_000 });
// The files are converted in-thread (mammoth, the Excel reader): with every test file running at once that can take
// longer than testing-library's default second.
configure({ asyncUtilTimeout: 10_000 });

// happy-dom has no layout: size the tables' scroll viewports so the virtualizer renders their rows.
const isGrid = (el: HTMLElement) => el.classList?.contains('ge-fp-grid') === true;
const sizes = ['offsetHeight', 'offsetWidth', 'clientHeight'] as const;
const saved = sizes.map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)] as const);
for (const k of sizes)
  Object.defineProperty(HTMLElement.prototype, k, {
    configurable: true,
    get(this: HTMLElement) {
      return isGrid(this) ? (k === 'offsetWidth' ? 900 : 500) : 0;
    },
  });
afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(HTMLElement.prototype, k, d);
    else Reflect.deleteProperty(HTMLElement.prototype, k);
  }
});

const ASSETS = 'docs/reports/q3-review.assets';

function mount(path: string) {
  location.hash = `#/changes?group=unstaged&path=${encodeURIComponent(path)}`;
  const services = createMockServices({ startWithRepository: true, latencyMs: 0, sampleFiles: true });
  render(
    <ServicesProvider services={services}>
      <ChangesScreen />
    </ServicesProvider>,
  );
  return services;
}

const view = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

afterEach(() => cleanup());

describe('diffs of files that are not pages (FR-ASSET-14, D-40)', () => {
  it('compares two workbooks row by row: sheet tabs with marks, the summary, changed cells, the hatched gap', async () => {
    const user = userEvent.setup();
    mount(`${ASSETS}/budget.xlsx`);
    const compare = await screen.findByTestId('file-compare');
    expect(view('Preview').getAttribute('aria-pressed')).toBe('true');
    expect(view('Text').disabled).toBe(false);
    // Preview has no layout, whitespace or change counter (they are for Text).
    expect(screen.queryByRole('group', { name: 'Diff layout' })).toBeNull();
    expect(screen.queryByTestId('change-counter')).toBeNull();
    expect(within(compare).getByTestId('file-compare-summary').textContent).toBe('1 row added · 3 rows changed');
    expect(within(compare).getByRole('tab', { name: /Budget/ }).textContent).toBe('BudgetM');
    const before = within(compare).getByRole('table', { name: 'Before, Budget' });
    const after = within(compare).getByRole('table', { name: 'After, Budget' });
    // Both sides have a row for every aligned row (the gap of the added row is hidden from assistive technology).
    expect(before.querySelectorAll('.ge-fp-grid__row')).toHaveLength(after.querySelectorAll('.ge-fp-grid__row').length);
    expect(after.querySelector('.is-add .is-changed')?.textContent).toBe('101250');
    expect(before.querySelector('.is-del .is-changed')?.textContent).toBe('98500');
    expect(before.querySelectorAll('.is-filler')).toHaveLength(1);
    await user.click(within(compare).getByRole('tab', { name: /Notes/ }));
    await waitFor(() => expect(within(compare).getByTestId('file-compare-summary').textContent).toBe('2 rows changed'));
  });

  it('shows the text of an Office file in the Text view', async () => {
    const user = userEvent.setup();
    mount(`${ASSETS}/budget.xlsx`);
    await screen.findByTestId('file-compare');
    await user.click(view('Text'));
    await waitFor(() => expect(screen.queryByTestId('file-compare')).toBeNull());
    expect(screen.getByRole('group', { name: 'Diff layout' })).toBeTruthy();
    expect(screen.getByTestId('diff-panel').textContent).toContain('Sheet: Budget');
    expect(screen.getByTestId('change-counter').textContent).toMatch(/of/);
  });

  it('shows both versions of a PDF side by side, with Text off', async () => {
    mount(`${ASSETS}/q3-report.pdf`);
    const compare = await screen.findByTestId('file-compare');
    expect(view('Text').disabled).toBe(true);
    expect(within(compare).getByRole('region', { name: 'Before' }).textContent).toContain('PDF document');
    expect(within(compare).getByRole('region', { name: 'After' }).textContent).toContain('PDF document');
  });

  it('shows a new file next to an empty side', async () => {
    mount(`${ASSETS}/kickoff.pptx`);
    const compare = await screen.findByTestId('file-compare');
    expect(within(compare).getByRole('region', { name: 'Before' }).textContent).toContain('This file is new.');
    expect(within(compare).getByRole('region', { name: 'After' }).textContent).toContain('Q4 kickoff');
  });
});
