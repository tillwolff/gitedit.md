import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeSourceDiff, diffMarkdown, linkChanges, toRenderedDiffBlocks, toSourceDiffRows } from '@gitedit/diff';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import type { PageDiffView } from '../services/types';
import { DEPLOY_MD, DEPLOY_MD_AT_7D3A1F2 } from '../services/mock/data/pages';
import { PageDiffPanel } from './PageDiffPanel';

function setup(diff: PageDiffView, variant: 'changes' | 'compare' = 'changes', services: MockAppServices = createMockServices({ startWithRepository: true })) {
  const view = render(
    <ServicesProvider services={services}>
      <PageDiffPanel diff={diff} status="ready" variant={variant} />
    </ServicesProvider>,
  );
  return { services, ...view };
}

async function setView(services: MockAppServices, view: 'rendered' | 'source', layout: 'inline' | 'split') {
  await act(() => services.settings.update({ diff: { ...services.settings.value.get().diff, view, layout } }));
}

/** A PageDiffView built from the real engine (as the real services will return it). */
function engineDiff(oldText: string, newText: string, path = 'docs/guides/x.md'): PageDiffView {
  const page = diffMarkdown(oldText, newText);
  const model = computeSourceDiff(oldText, newText);
  const source = toSourceDiffRows(model);
  return {
    title: 'X',
    path,
    displayPath: 'guides/x.md',
    additions: model.additions,
    deletions: model.deletions,
    chip: null,
    left: { label: 'main', detail: '2e9c0aa', date: '2026-08-30T10:00:00Z' },
    right: { label: 'docs/deploy-guide', detail: '5b20d4e', date: '2026-09-24T10:00:00Z' },
    changes: linkChanges(page, source),
    rendered: toRenderedDiffBlocks(page),
    source,
    frontMatter: page.frontMatter,
    binary: null,
  };
}

/** Blank line between Markdown blocks. */
const BL = '\n\n';

const counter = () => screen.getByTestId('change-counter').textContent;

describe('PageDiffPanel (Changes.md §2.2, Compare.md §2.2; FR-DIFF-04..11)', () => {
  beforeEach(() => {
    location.hash = '#/changes';
  });
  afterEach(() => cleanup());

  it('shows the Changes board header and the source diff with "1 of 3"', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'source', 'inline');
    const diff = await services.git.fileDiff({ group: 'staged', path: 'docs/guides/deploy.md' });
    setup(diff, 'changes', services);
    const header = screen.getByRole('banner');
    expect(within(header).getByRole('heading', { name: 'Deploy to production' })).toBeTruthy();
    expect(header.textContent).toContain('guides/deploy.md');
    expect(header.textContent).toContain('Staged');
    expect(header.textContent).toContain('+18');
    expect(header.textContent).toContain('−3');
    expect(screen.getByRole('group', { name: 'Diff view' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Source' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Ignore whitespace' })).toBeTruthy();
    expect(counter()).toBe('1 of 3');
    const src = screen.getByTestId('source-diff');
    expect(src.textContent).toContain('@@ -10,20 +10,35 @@');
    expect(src.textContent).toContain('Show 3 unchanged lines');
    expect(src.textContent).toContain('Show 6 unchanged lines');
    // Word highlights (FR-DIFF-04).
    expect([...src.querySelectorAll('.ge-dv-w--add')].map((e) => e.textContent?.replace(/^inserted /, ''))).toContain(' of the platform, from a');
    expect(src.querySelectorAll('.ge-dv-line.ge-dv-k-add').length).toBe(18);
    expect(src.querySelectorAll('.ge-dv-line.ge-dv-k-del').length).toBe(3);
  });

  it('pairs source rows side by side with hatched fillers and HEAD | Staged column labels', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'source', 'split');
    const diff = await services.git.fileDiff({ group: 'staged', path: 'docs/guides/deploy.md' });
    setup(diff, 'changes', services);
    const cols = screen.getByTestId('diff-columns').textContent;
    expect(cols).toContain('HEAD');
    expect(cols).toContain('5b20d4e');
    expect(cols).toContain('Staged');
    expect(cols).toContain('index');
    const src = screen.getByTestId('source-diff');
    // del 12/13 + add 12–14 → 3 rows, add 20–33 → 14 rows with a filler, del 28 + add 43 → 1 row.
    expect(src.querySelectorAll('.ge-dv-half.ge-dv-k-none').length).toBe(1 + 14);
  });

  it('navigates changes with the buttons and Alt ↓ / Alt ↑', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'source', 'inline');
    const diff = await services.git.fileDiff({ group: 'staged', path: 'docs/guides/deploy.md' });
    setup(diff, 'changes', services);
    const user = userEvent.setup();
    const prev = screen.getByRole('button', { name: 'Previous change' });
    const next = screen.getByRole('button', { name: 'Next change' });
    expect(prev.hasAttribute('disabled') || prev.getAttribute('data-disabled') === 'true').toBe(true);
    await user.click(next);
    expect(counter()).toBe('2 of 3');
    expect(document.querySelector('.is-current-change')).toBeTruthy();
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(counter()).toBe('3 of 3');
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(counter()).toBe('2 of 3');
  });

  it('renders the rendered diff: tints, word segments, alert, Mermaid "new", fold, split hatch', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'inline');
    const diff = await services.git.fileDiff({ group: 'staged', path: 'docs/guides/deploy.md' });
    const { unmount } = setup(diff, 'changes', services);
    let r = screen.getByTestId('rendered-diff');
    expect(r.querySelectorAll('.ge-dv-cell--add').length).toBe(3);
    expect(r.querySelector('[role="note"]')?.textContent).toContain('Warning');
    expect(r.textContent).toContain('mermaid · new');
    expect(r.textContent).toContain('1 unchanged code block');
    const del = [...r.querySelectorAll('.ge-dv-seg--del')].map((e) => e.textContent);
    expect(del.join('')).toContain('deploy');
    expect(counter()).toBe('1 of 5');
    expect(screen.queryByRole('button', { name: 'Ignore whitespace' })).toBeNull();
    unmount();
    await setView(services, 'rendered', 'split');
    setup(diff, 'changes', services);
    r = screen.getByTestId('rendered-diff');
    // Blocks 4, 5 and 6 are new: hatched old side.
    expect(r.querySelectorAll('.ge-dv-cell--empty').length).toBe(3);
    // The old side of block 10 drops the inserted words, the new side the deleted ones.
    const row10 = [...r.querySelectorAll('[data-nav-id="b10"]')];
    expect(row10).toHaveLength(2);
    expect(row10[0]!.textContent).not.toContain('deploy-staging');
    expect(row10[1]!.textContent).toContain('deploy-staging');
    expect(row10[1]!.textContent).not.toMatch(/deleted deploy\b/);
  });

  it('shows math before/after and "Show TeX source diff" switches to the source view (FR-DIFF-08)', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'inline');
    const session = await services.compare.open({ base: { kind: 'branch', name: 'main' }, compare: { kind: 'branch', name: 'docs/deploy-guide' } });
    const diff = await services.compare.pageDiff(session.id, 'docs/architecture/backend.md');
    setup(diff, 'compare', services);
    expect(screen.getByText('Before')).toBeTruthy();
    expect(screen.getByText('After')).toBeTruthy();
    // Table cell level diff (FR-DIFF-07): the deleted row is tinted, the inserted row too.
    const table = screen.getByRole('table');
    expect(table.querySelectorAll('.ge-dv-table__cell.is-add').length).toBe(4);
    expect(table.querySelectorAll('.ge-dv-table__cell.is-del').length).toBe(4);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Show TeX source diff' }));
    await waitFor(() => expect(services.settings.value.get().diff.view).toBe('source'));
    expect(screen.getByTestId('source-diff')).toBeTruthy();
  });

  it('compare column labels carry branch, sha and date', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'split');
    const session = await services.compare.open({ base: { kind: 'branch', name: 'main' }, compare: { kind: 'branch', name: 'docs/deploy-guide' } });
    const diff = await services.compare.pageDiff(session.id, 'docs/architecture/backend.md');
    setup(diff, 'compare', services);
    const cols = screen.getByTestId('diff-columns');
    expect(cols.textContent).toContain('main');
    expect(cols.textContent).toContain('docs/deploy-guide');
    expect(cols.querySelector('.ge-dv-columns__label.is-mono')).toBeTruthy();
  });

  it('expands engine folds, collapses unchanged parts on and off, and toggles ignore whitespace', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'source', 'inline');
    const lines = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}.`);
    const oldText = lines.join('\n\n') + '\n';
    const newText = oldText.replace('Line 2.', 'Line two.').replace('Line 38.', 'Line thirty-eight.');
    setup(engineDiff(oldText, newText), 'compare', services);
    const user = userEvent.setup();
    const fold = screen.getAllByRole('button', { name: /^Show \d+ unchanged lines$/ })[0]!;
    const before = document.querySelectorAll('.ge-dv-line').length;
    await user.click(fold);
    expect(document.querySelectorAll('.ge-dv-line').length).toBeGreaterThan(before);
    const collapse = screen.getByRole('button', { name: 'Collapse unchanged' });
    expect(collapse.getAttribute('aria-pressed')).toBe('true');
    await user.click(collapse);
    expect(screen.queryAllByRole('button', { name: /unchanged lines$/ })).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Ignore whitespace' }));
    await waitFor(() => expect(services.settings.value.get().diff.ignoreWhitespace).toBe(true));
  });

  it('shows the front matter property table (FR-DIFF-10) and its change first', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'inline');
    const a = '---\ntitle: Deploy\nowner: ops\n---\n\n# Deploy\n\nText.\n';
    const b = '---\ntitle: Deploy to production\nowner: ops\ntags: [release]\n---\n\n# Deploy\n\nText.\n';
    setup(engineDiff(a, b), 'compare', services);
    const props = screen.getByRole('region', { name: 'Properties' });
    expect(props.textContent).toContain('title');
    expect(props.textContent).toContain('Deploy to production');
    expect(props.textContent).toContain('tags');
    expect(counter()).toBe('1 of 1');
  });

  it('renders the real engine output for the fixture deploy page in all four view/layout combinations', async () => {
    const services = createMockServices({ startWithRepository: true });
    const diff = engineDiff(DEPLOY_MD_AT_7D3A1F2, DEPLOY_MD, 'docs/guides/deploy.md');
    expect(diff.changes.length).toBeGreaterThan(0);
    for (const view of ['rendered', 'source'] as const)
      for (const layout of ['inline', 'split'] as const) {
        await setView(services, view, layout);
        const { unmount } = setup(diff, 'compare', services);
        const body = screen.getByTestId(view === 'rendered' ? 'rendered-diff' : 'source-diff');
        expect(body.querySelectorAll('[data-nav-id]').length).toBeGreaterThan(0);
        expect(counter()).toMatch(/^1 of \d+$/);
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Next change' }));
        const total = Number(counter()!.split(' of ')[1]);
        expect(counter()).toMatch(total > 1 ? /^2 of/ : /^1 of/);
        unmount();
      }
  });

  it('shows other text files (.gitedit/config.yml) as a source diff, with Rendered disabled', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'inline');
    setup(engineDiff('# Settings\nversion: 1\n', '# Settings\nversion: 2\n', '.gitedit/config.yml'), 'changes', services);
    expect(screen.getByTestId('source-diff')).toBeTruthy();
    expect(screen.queryByTestId('rendered-diff')).toBeNull();
    expect((screen.getByRole('button', { name: 'Rendered' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('tints a replaced inline code span as a whole box, red on the old side and green on the new side (F50)', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'split');
    setup(engineDiff('Then `OldCalculator` uses the `angle` in degrees.\n', 'Then `NewCalculator` uses the `angle` in radians.\n'), 'compare', services);
    const r = screen.getByTestId('rendered-diff');
    const boxes = [...r.querySelectorAll('.ge-dv-seg--box')];
    expect(boxes.map((e) => [e.classList.contains('ge-dv-seg--del') ? 'del' : 'add', e.querySelector('code')?.textContent])).toEqual([
      ['del', 'OldCalculator'],
      ['add', 'NewCalculator'],
    ]);
    // Changed words stay plain tinted segments; the unchanged code span is neither tinted nor boxed.
    const words = [...r.querySelectorAll('.ge-dv-seg--del, .ge-dv-seg--add')].filter((e) => !e.classList.contains('ge-dv-seg--box'));
    expect(words.map((e) => e.textContent)).toEqual(['deleted degrees', 'inserted radians']); // with the screen reader prefix
    const angle = [...r.querySelectorAll('.ge-dv-seg')].filter((e) => e.querySelector('code')?.textContent === 'angle');
    expect(angle).toHaveLength(2);
    for (const e of angle) expect(e.className).toBe('ge-dv-seg');
  });

  it('says "No differences" for identical sides', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'inline');
    setup(engineDiff('# Same\n\nText.\n', '# Same\n\nText.\n'), 'compare', services);
    expect(screen.getByTestId('diff-empty').textContent).toContain('No differences');
    expect(counter()).toBe('No changes');
  });

  it('shows embedded images and diagrams of the old side at the old revision (regression: both sides showed the new one)', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'split');
    vi.spyOn(services.pages, 'assetUrl').mockImplementation((p, rev) => `asset://${rev ?? 'worktree'}/${p}`);
    const oldText = ['# X', 'Intro.', '![Overview](overview.drawio.svg)', '![Flow](flow.png)'].join(BL);
    const newText = ['# X', 'Intro, changed.', '![Overview](overview.drawio.svg)', '![Flow](flow-v2.png)'].join(BL);
    setup({ ...engineDiff(oldText, newText), assetRevs: { old: '2e9c0aa', new: null } }, 'compare', services);
    const srcs = () => [...document.querySelectorAll<HTMLImageElement>('img[data-asset-path]')].map((i) => i.getAttribute('src'));
    await waitFor(() => expect(srcs()).toHaveLength(4));
    // The unchanged diagram embed: its old version on the left, its new one on the right.
    expect(srcs()).toEqual(
      expect.arrayContaining([
        'asset://2e9c0aa/docs/guides/overview.drawio.svg',
        'asset://worktree/docs/guides/overview.drawio.svg',
        'asset://2e9c0aa/docs/guides/flow.png',
        'asset://worktree/docs/guides/flow-v2.png',
      ]),
    );
    expect(srcs()).not.toContain('asset://worktree/docs/guides/flow.png');
  });

  describe('a long page (NFR-04: rows nobody can see are not rendered)', () => {
    const para = (i: number) => `Paragraph ${i} of a long page.`;
    const OLD_LONG = `${Array.from({ length: 1500 }, (_, i) => para(i)).join(BL)}\n`;

    it('mounts only the rows near the view, in every view and layout', async () => {
      const services = createMockServices({ startWithRepository: true });
      // Every paragraph changed: 1,500 changes, 3,000 changed source lines.
      const diff = engineDiff(OLD_LONG, OLD_LONG.replace(/of a long page/g, 'of a longer page'));
      expect(diff.source.length).toBeGreaterThan(3000);
      for (const view of ['rendered', 'source'] as const)
        for (const layout of ['inline', 'split'] as const) {
          await setView(services, view, layout);
          const { unmount } = setup(diff, 'changes', services);
          const body = screen.getByTestId(view === 'rendered' ? 'rendered-diff' : 'source-diff');
          // happy-dom has no layout: the first screen is the virtualizer's initial guess (900 px) plus overscan.
          expect(body.querySelectorAll('[data-index]').length).toBeGreaterThan(5);
          // Blocks and lines in the document (a split row holds two).
          expect(body.querySelectorAll('[data-nav-id]').length).toBeLessThan(250);
          expect(body.textContent).toContain('Paragraph 0 of a');
          expect(body.textContent).not.toContain('Paragraph 1499 of a');
          expect(counter()).toBe('1 of 1500');
          unmount();
        }
    });

    it('scrolls a change that is not mounted into view (Next change, Previous change)', async () => {
      const services = createMockServices({ startWithRepository: true });
      await setView(services, 'source', 'inline');
      const changed = OLD_LONG.replace(para(0), 'First paragraph changed.').replace(para(1499), 'Last paragraph changed.');
      setup(engineDiff(OLD_LONG, changed), 'changes', services);
      // happy-dom has no layout: give the body the scroll range a browser would (the rows' total height).
      const scroller = document.querySelector('.ge-dv-body')!;
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 1_000_000 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 900 });
      const user = userEvent.setup();
      // Collapse unchanged off: all 3,000 lines.
      await user.click(screen.getByRole('button', { name: 'Collapse unchanged' }));
      const src = screen.getByTestId('source-diff');
      expect(src.querySelectorAll('[data-index]').length).toBeLessThan(120);
      expect(src.textContent).not.toContain('Last paragraph changed.');
      await user.click(screen.getByRole('button', { name: 'Next change' }));
      expect(counter()).toBe('2 of 2');
      // The body was scrolled to the change's estimated place; a browser then fires `scroll`, happy-dom does not.
      expect(scroller.scrollTop).toBeGreaterThan(50_000);
      act(() => void scroller.dispatchEvent(new Event('scroll')));
      await waitFor(() => expect(src.textContent).toContain('Last paragraph changed.'));
      // The change starts with its removed line.
      expect(src.querySelector('.is-current-change')?.textContent).toContain('Paragraph 1499 of a long page.');
      // The rendered view as well (switching views keeps the scroll position: back to the first change, then on).
      await setView(services, 'rendered', 'split');
      const rendered = screen.getByTestId('rendered-diff');
      await user.click(screen.getByRole('button', { name: 'Previous change' }));
      act(() => void scroller.dispatchEvent(new Event('scroll')));
      await waitFor(() => expect(rendered.textContent).not.toContain('Paragraph 1499 of a'));
      await user.click(screen.getByRole('button', { name: 'Next change' }));
      act(() => void scroller.dispatchEvent(new Event('scroll')));
      await waitFor(() => expect(rendered.querySelector('.is-current-change')?.textContent).toContain('Paragraph 1499 of a'));
    });
  });

  it('resolves the old side of a moved page against its old folder', async () => {
    const services = createMockServices({ startWithRepository: true });
    await setView(services, 'rendered', 'split');
    vi.spyOn(services.pages, 'assetUrl').mockImplementation((p, rev) => `asset://${rev ?? 'worktree'}/${p}`);
    const oldText = ['# X', 'Intro.', '![Overview](overview.drawio.svg)'].join(BL);
    const newText = ['# X', 'Intro, changed.', '![Overview](overview.drawio.svg)'].join(BL);
    setup({ ...engineDiff(oldText, newText, 'docs/new/x.md'), oldPath: 'docs/old/x.md', assetRevs: { old: 'HEAD', new: ':' } }, 'changes', services);
    const srcs = () => [...document.querySelectorAll<HTMLImageElement>('img[data-asset-path]')].map((i) => i.getAttribute('src'));
    await waitFor(() => expect(srcs()).toHaveLength(2));
    expect(srcs().sort()).toEqual(['asset://:/docs/new/overview.drawio.svg', 'asset://HEAD/docs/old/overview.drawio.svg']);
  });
});
