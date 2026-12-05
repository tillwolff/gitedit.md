import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SegmentedControl } from '../src/index';

/** Problems panel "All pages | This page" (FR-CHECK-05): the 24 px `xs` segmented control. */
describe('SegmentedControl xs', () => {
  it('renders the xs size with aria-pressed segments and disabled ones', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <SegmentedControl
        label="Which pages"
        size="xs"
        value="all"
        onChange={onChange}
        options={[
          { value: 'all', label: 'All pages' },
          { value: 'page', label: 'This page', disabled: true },
        ]}
      />,
    );
    const group = screen.getByRole('group', { name: 'Which pages' });
    expect(group.className).toContain('ge-segmented--xs');
    expect(screen.getByRole('button', { name: 'All pages' }).getAttribute('aria-pressed')).toBe('true');
    const page = screen.getByRole('button', { name: 'This page' });
    expect(page.getAttribute('aria-pressed')).toBe('false');
    expect(page.hasAttribute('disabled')).toBe(true);
    await user.click(page);
    expect(onChange).not.toHaveBeenCalled();
  });
});
