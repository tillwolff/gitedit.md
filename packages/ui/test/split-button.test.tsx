import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Menu, MenuItem, SplitButton } from '../src/index';

/** Problems board "Run checks | All pages ▾" (FR-CHECK-01): a main action joined to a menu of what it applies to. */
function renderSplit(o: { isDisabled?: boolean; onPress?: () => void; onAction?: (key: unknown) => void } = {}) {
  return render(
    <SplitButton
      label="Run checks"
      icon="list-checks"
      onPress={o.onPress ?? (() => {})}
      hint="Press to check all pages again"
      menuLabel="All pages"
      menuAriaLabel="Choose pages to check: all pages, this page, pages changed on this branch"
      menuHint="Press to choose which pages to check"
      isDisabled={o.isDisabled ?? false}
      data-testid="run"
      menu={
        <Menu aria-label="Pages to check" placement="bottom end" onAction={(k) => o.onAction?.(k)}>
          <MenuItem id="all">All pages</MenuItem>
          <MenuItem id="page">This page</MenuItem>
          <MenuItem id="branch">Pages changed on this branch</MenuItem>
        </Menu>
      }
    >
      Run checks
    </SplitButton>,
  );
}

describe('SplitButton', () => {
  it('is a named group of two buttons: the action and a menu button showing its choice', () => {
    renderSplit();
    const group = screen.getByRole('group', { name: 'Run checks' });
    expect(group.className).toContain('ge-split-button');
    const main = screen.getByRole('button', { name: 'Run checks' });
    expect(main.className).toContain('ge-split-button__main');
    expect(main.querySelector('[data-icon="list-checks"]')).toBeTruthy();
    const menu = screen.getByRole('button', { name: 'Choose pages to check: all pages, this page, pages changed on this branch' });
    expect(menu.textContent).toBe('All pages');
    expect(menu.getAttribute('aria-haspopup')).toBe('true');
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('run-main')).toBe(main);
    expect(screen.getByTestId('run-menu')).toBe(menu);
  });

  it('runs the action from the main half (mouse and keyboard)', async () => {
    const user = userEvent.setup();
    const onPress = vi.fn();
    renderSplit({ onPress });
    await user.click(screen.getByRole('button', { name: 'Run checks' }));
    expect(onPress).toHaveBeenCalledTimes(1);
    await user.keyboard('{Enter}');
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('opens the menu from the menu half, picks an item and returns focus to the menu half', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    renderSplit({ onAction });
    const half = screen.getByTestId('run-menu');
    await user.click(half);
    // Inside a MenuTrigger react-aria labels the menu by its trigger (aria-labelledby wins over aria-label).
    const menu = await screen.findByRole('menu', { name: /^Choose pages to check/ });
    expect(half.getAttribute('aria-expanded')).toBe('true');
    expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(3);
    await user.click(screen.getByRole('menuitem', { name: 'This page' }));
    expect(onAction).toHaveBeenCalledWith('page');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(half));
  });

  it('opens the menu with the keyboard (Tab to the menu half, ArrowDown) and closes it with Escape', async () => {
    const user = userEvent.setup();
    renderSplit();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId('run-main'));
    await user.tab();
    const half = screen.getByTestId('run-menu');
    expect(document.activeElement).toBe(half);
    await user.keyboard('{ArrowDown}');
    await screen.findByRole('menu', { name: /^Choose pages to check/ });
    expect(half.getAttribute('aria-expanded')).toBe('true');
    // Arrow keys inside positioned popovers need layout (happy-dom has none): covered by the Playwright checks spec.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(half);
  });

  it('disables only the main half', async () => {
    const user = userEvent.setup();
    const onPress = vi.fn();
    renderSplit({ isDisabled: true, onPress });
    const main = screen.getByTestId('run-main');
    expect(main.hasAttribute('disabled')).toBe(true);
    await user.click(main);
    expect(onPress).not.toHaveBeenCalled();
    const half = screen.getByTestId('run-menu');
    expect(half.hasAttribute('disabled')).toBe(false);
    await user.click(half);
    expect(await screen.findByRole('menu')).toBeTruthy();
  });

  it('shows the "Press to …" hint of each half on keyboard focus', async () => {
    const user = userEvent.setup();
    renderSplit();
    await user.tab();
    expect((await screen.findByRole('tooltip')).textContent).toContain('Press to check all pages again');
    await user.tab();
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toContain('Press to choose which pages to check'));
  });
});
