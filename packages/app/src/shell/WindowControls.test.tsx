import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ValueStore } from '@gitedit/platform';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import type { WindowFrameService, WindowFrameState } from '../services/types';
import { WindowControls } from './WindowControls';

function frame(): WindowFrameService & { readonly state: ValueStore<WindowFrameState> } {
  return {
    state: new ValueStore<WindowFrameState>({ maximized: false, focused: true }),
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

describe('WindowControls (Window frame board)', () => {
  afterEach(() => cleanup());

  it('draws nothing and leaves <html> alone when the OS draws the frame', () => {
    render(
      <ServicesProvider services={createMockServices()}>
        <WindowControls />
      </ServicesProvider>,
    );
    expect(screen.queryByRole('group', { name: 'Window' })).toBeNull();
    expect(document.documentElement.dataset['windowFrame']).toBeUndefined();
  });

  it('shows Minimize, Maximize and Close and calls the window for each', async () => {
    const f = frame();
    const { unmount } = render(
      <ServicesProvider services={createMockServices({ windowFrame: f })}>
        <WindowControls />
      </ServicesProvider>,
    );
    const group = screen.getByRole('group', { name: 'Window' });
    expect([...group.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Minimize', 'Maximize', 'Close']);
    expect(document.documentElement.dataset['windowFrame']).toBe('app');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Minimize' }));
    await user.click(screen.getByRole('button', { name: 'Maximize' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(f.minimize).toHaveBeenCalledOnce();
    expect(f.toggleMaximize).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();

    unmount();
    expect(document.documentElement.dataset['windowFrame']).toBeUndefined();
  });

  it('turns Maximize into Restore down when maximized and greys out in an inactive window', () => {
    const f = frame();
    render(
      <ServicesProvider services={createMockServices({ windowFrame: f })}>
        <WindowControls />
      </ServicesProvider>,
    );
    act(() => f.state.set({ maximized: true, focused: false }));
    expect(screen.getByRole('button', { name: 'Restore down' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Maximize' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Window' }).classList.contains('is-inactive')).toBe(true);
  });
});
