import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TreeRow } from '../src/index';

/**
 * Page-tree problem badges on `TreeRow` (FR-CHECK-20, PageTree board): a red count pill when there are errors, else a
 * 6px dot (amber for warnings, grey for info only); decorative, the tooltip says what it counts.
 */
describe('TreeRow problems', () => {
  const row = (problems: Parameters<typeof TreeRow>[0]['problems'], o: { readonly status?: 'M' } = {}) =>
    render(<TreeRow depth={0} kind="page" label="Deploy to production" problems={problems} {...o} />).container.querySelector('.ge-tree-row')!;

  it('a red pill with the number of all problems when there are errors, before the git status', () => {
    const el = row({ count: 7, errors: 1, warnings: 6, label: '7 problems, 1 error' }, { status: 'M' });
    const pill = el.querySelector('.ge-tree-row__problems')!;
    expect(pill.textContent).toBe('7');
    expect(pill.getAttribute('aria-hidden')).toBe('true');
    expect(pill.getAttribute('title')).toBe('7 problems, 1 error');
    expect(el.querySelector('.ge-tree-row__problem-dot')).toBeNull();
    // Label, badge, then the status letter (PageTree board order).
    const order = Array.from(el.children).map((c) => c.className);
    expect(order.findIndex((c) => c.includes('ge-tree-row__problems'))).toBeGreaterThan(order.findIndex((c) => c.includes('ge-tree-row__label')));
    expect(order.findIndex((c) => c.includes('ge-tree-row__problems'))).toBeLessThan(order.length - 1);
    expect(row({ count: 1234, errors: 3, warnings: 0, label: 'many' }).querySelector('.ge-tree-row__problems')!.textContent).toBe('999+');
  });

  it('an amber dot for warnings only, a grey one for info only', () => {
    const warn = row({ count: 2, errors: 0, warnings: 2, label: '2 problems, 2 warnings' }).querySelector('.ge-tree-row__problem-dot')!;
    expect(warn.className).toContain('is-warning');
    expect(warn.getAttribute('aria-hidden')).toBe('true');
    expect(warn.getAttribute('title')).toBe('2 problems, 2 warnings');
    const info = row({ count: 1, errors: 0, warnings: 0, label: '1 problem' }).querySelector('.ge-tree-row__problem-dot')!;
    expect(info.className).toContain('is-info');
  });

  it('nothing without problems', () => {
    for (const problems of [null, undefined, { count: 0, errors: 0, warnings: 0, label: '' }]) {
      const el = row(problems);
      expect(el.querySelector('.ge-tree-row__problems, .ge-tree-row__problem-dot')).toBeNull();
    }
  });
});
