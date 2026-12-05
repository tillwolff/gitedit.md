import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Switch } from '../src/index';

/** Settings board switches: `role="switch"` + `aria-checked`, named by `aria-label` or the visible label. */
describe('Switch', () => {
  it('is a switch named by aria-label, unchecked by default, with the board track and knob', () => {
    const { container } = render(<Switch aria-label="Save automatically" />);
    const sw = screen.getByRole('switch', { name: 'Save automatically' }) as HTMLInputElement;
    expect(sw.checked).toBe(false);
    const root = container.querySelector('.ge-switch')!;
    expect(root.hasAttribute('data-selected')).toBe(false);
    const track = root.querySelector('.ge-switch__track')!;
    expect(track.getAttribute('aria-hidden')).toBe('true');
    expect(track.querySelector('.ge-switch__knob')).toBeTruthy();
    expect(root.querySelector('.ge-switch__label')).toBeNull();
  });

  it('toggles on click and reports every change (controlled)', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Controlled() {
      const [on, setOn] = useState(true);
      return (
        <Switch
          aria-label="Check spelling"
          isSelected={on}
          onChange={(v) => {
            onChange(v);
            setOn(v);
          }}
        />
      );
    }
    const { container } = render(<Controlled />);
    const sw = screen.getByRole('switch', { name: 'Check spelling' }) as HTMLInputElement;
    expect(sw.checked).toBe(true);
    expect(container.querySelector('.ge-switch')!.hasAttribute('data-selected')).toBe(true);
    await user.click(sw);
    expect(onChange).toHaveBeenLastCalledWith(false);
    expect(sw.checked).toBe(false);
    expect(container.querySelector('.ge-switch')!.hasAttribute('data-selected')).toBe(false);
    await user.click(sw);
    expect(onChange).toHaveBeenLastCalledWith(true);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('toggles with Space from the keyboard and shows the focus ring only for keyboard focus', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { container } = render(<Switch aria-label="Ignore whitespace changes" onChange={onChange} />);
    await user.tab();
    const sw = screen.getByRole('switch', { name: 'Ignore whitespace changes' }) as HTMLInputElement;
    expect(document.activeElement).toBe(sw);
    expect(container.querySelector('.ge-switch')!.hasAttribute('data-focus-visible')).toBe(true);
    await user.keyboard(' ');
    expect(onChange).toHaveBeenCalledWith(true);
    expect(sw.checked).toBe(true);
  });

  it('a visible label names the switch and toggles it too', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Switch onChange={onChange}>Prepare the diagram editor after start-up</Switch>);
    const sw = screen.getByRole('switch', { name: 'Prepare the diagram editor after start-up' });
    expect(sw).toBeTruthy();
    await user.click(screen.getByText('Prepare the diagram editor after start-up'));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('does nothing when disabled', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { container } = render(<Switch aria-label="Check links to other websites" isDisabled defaultSelected onChange={onChange} />);
    const sw = screen.getByRole('switch', { name: 'Check links to other websites' }) as HTMLInputElement;
    expect(sw.disabled).toBe(true);
    await user.click(sw);
    expect(onChange).not.toHaveBeenCalled();
    expect(sw.checked).toBe(true);
    expect(container.querySelector('.ge-switch')!.hasAttribute('data-disabled')).toBe(true);
  });

  it('is described by aria-describedby (the Settings row description)', () => {
    render(
      <>
        <p id="autosave-description">Saves your edits to the files while you type.</p>
        <Switch aria-label="Save automatically" aria-describedby="autosave-description" />
      </>,
    );
    const sw = screen.getByRole('switch', { name: 'Save automatically' });
    expect(sw.getAttribute('aria-describedby')).toBe('autosave-description');
  });

  it('reports aria-checked through the native checkbox state for assistive technology', async () => {
    const user = userEvent.setup();
    render(<Switch aria-label="Wide pages" />);
    const sw = screen.getByRole('switch', { name: 'Wide pages' }) as HTMLInputElement;
    expect(sw.type).toBe('checkbox');
    expect(sw.getAttribute('role')).toBe('switch');
    await user.click(sw);
    expect(sw.checked).toBe(true);
  });

  it('passes className and style through', () => {
    const { container } = render(<Switch aria-label="Wide" className="extra" style={{ marginLeft: 4 }} />);
    const root = container.querySelector('.ge-switch') as HTMLElement;
    expect(root.classList.contains('extra')).toBe(true);
    expect(root.style.marginLeft).toBe('4px');
  });
});
