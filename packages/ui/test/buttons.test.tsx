import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button, IconButton, LinkButton, SegmentedControl, TextLink, ToggleButton, Tooltip, TooltipBubble } from '../src/index';

describe('Button', () => {
  it('is a button with its label as name and runs onPress from the keyboard', async () => {
    const user = userEvent.setup();
    const onPress = vi.fn();
    render(
      <Button variant="primary" size={36} onPress={onPress}>
        Commit 2 files
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Commit 2 files' });
    expect(button.className).toContain('ge-button--primary');
    expect(button.className).toContain('ge-button--h36');
    await user.tab();
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('maps named sizes to board heights and shows icons, shortcut and trailing text', () => {
    render(
      <>
        <Button size="lg">Large</Button>
        <Button shortcut="Ctrl S">Save</Button>
        <Button size={48} icon="download" trailing="HTTPS or SSH">
          Clone a repository
        </Button>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Large' }).className).toContain('ge-button--h40');
    const save = screen.getByRole('button', { name: /Save/ });
    expect(save.querySelector('kbd')!.textContent).toBe('Ctrl S');
    expect(save.querySelector('kbd')!.className).toContain('ge-kbd--inButton');
    const clone = screen.getByRole('button', { name: /Clone a repository/ });
    expect(clone.querySelector('svg[data-icon="download"]')!.getAttribute('width')).toBe('18');
    expect(clone.textContent).toContain('HTTPS or SSH');
  });

  it('is disabled without firing', async () => {
    const user = userEvent.setup();
    const onPress = vi.fn();
    render(
      <Button variant="primary" isDisabled onPress={onPress}>
        Open branch
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Open branch' });
    expect(button.hasAttribute('disabled')).toBe(true);
    await user.click(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('shows the ghost button hint as a tooltip on keyboard focus and describes the button with it', async () => {
    const user = userEvent.setup();
    render(
      <Button variant="ghost" hint="Press to stage all files">
        Stage all
      </Button>,
    );
    await user.tab();
    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toBe('Press to stage all files');
    const button = screen.getByRole('button', { name: 'Stage all' });
    expect(button.getAttribute('aria-describedby')).toBe(tip.id);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('renders link buttons and text links as links', () => {
    render(
      <>
        <LinkButton href="#/branch" size={36}>
          Cancel
        </LinkButton>
        <TextLink variant="arrow" href="#/history">
          View page history
        </TextLink>
      </>,
    );
    expect(screen.getByRole('link', { name: 'Cancel' }).className).toContain('ge-button--secondary');
    const history = screen.getByRole('link', { name: 'View page history' });
    expect(history.getAttribute('href')).toBe('#/history');
    expect(history.querySelector('svg[data-icon="arrow-right"]')).toBeTruthy();
  });
});

describe('IconButton', () => {
  // Pointer hover is covered by the Playwright gallery test (happy-dom has no hover modality).
  it('always has an accessible label and a "Press to" tooltip on focus', async () => {
    const user = userEvent.setup();
    render(<IconButton icon="more-horizontal" label="More page actions" hint="Press to see more page actions" />);
    const button = screen.getByRole('button', { name: 'More page actions' });
    expect(button.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
    expect(button.querySelector('svg')!.getAttribute('width')).toBe('17');
    await user.tab();
    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toBe('Press to see more page actions');
  });

  it('toggle appearance exposes aria-pressed; open state shows the pressed look', () => {
    render(
      <>
        <IconButton icon="image" appearance="toggle" pressed label="Show images and diagrams" hint="Press to hide images and diagrams" />
        <IconButton icon="history" appearance="inverse" pressed label="Close page history" hint="Press to close the page history" />
      </>,
    );
    expect(screen.getByRole('button', { name: 'Show images and diagrams' }).getAttribute('aria-pressed')).toBe('true');
    const inverse = screen.getByRole('button', { name: 'Close page history' });
    expect(inverse.className).toContain('is-pressed');
    expect(inverse.hasAttribute('aria-pressed')).toBe(false);
  });

  it('applies the board sizes', () => {
    render(<IconButton icon="arrow-up" size={28} appearance="bordered" label="Previous change" hint="Press to go to the previous change" />);
    const button = screen.getByRole('button', { name: 'Previous change' });
    expect(button.className).toContain('ge-icon-button--s28');
    expect(button.className).toContain('ge-icon-button--bordered');
    expect(button.querySelector('svg')!.getAttribute('width')).toBe('14');
  });
});

describe('ToggleButton', () => {
  it('toggles aria-pressed', async () => {
    const user = userEvent.setup();
    function Split() {
      const [on, setOn] = useState(false);
      return (
        <ToggleButton icon="split" isSelected={on} onChange={setOn}>
          Split
        </ToggleButton>
      );
    }
    render(<Split />);
    const button = screen.getByRole('button', { name: 'Split' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await user.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('SegmentedControl', () => {
  function Mode({ disabled = false }: { disabled?: boolean }) {
    const [v, setV] = useState<'read' | 'edit'>('read');
    return (
      <SegmentedControl
        label="View mode"
        value={v}
        onChange={setV}
        options={[
          { value: 'read', label: 'Read', icon: 'eye' },
          { value: 'edit', label: 'Edit', icon: 'pencil', disabled },
        ]}
      />
    );
  }

  it('is a labelled group of pressed buttons and switches on press', async () => {
    const user = userEvent.setup();
    render(<Mode />);
    const group = screen.getByRole('group', { name: 'View mode' });
    const read = screen.getByRole('button', { name: 'Read' });
    const edit = screen.getByRole('button', { name: 'Edit' });
    expect(group.contains(read)).toBe(true);
    expect(read.getAttribute('aria-pressed')).toBe('true');
    expect(edit.getAttribute('aria-pressed')).toBe('false');
    await user.click(edit);
    expect(edit.getAttribute('aria-pressed')).toBe('true');
    expect(edit.className).toContain('is-active');
  });

  it('keeps disabled segments out of reach', async () => {
    const user = userEvent.setup();
    render(<Mode disabled />);
    const edit = screen.getByRole('button', { name: 'Edit' });
    expect(edit.hasAttribute('disabled')).toBe(true);
    await user.click(edit);
    expect(edit.getAttribute('aria-pressed')).toBe('false');
  });

  it('icon variant names each segment by its label', () => {
    render(
      <SegmentedControl
        label="Show changed files as"
        variant="icon"
        value="list"
        onChange={() => {}}
        options={[
          { value: 'list', label: 'List', icon: 'list', hint: 'Press to show a list' },
          { value: 'tree', label: 'Page tree', icon: 'list-tree', hint: 'Press to show the page tree' },
        ]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Page tree' }).textContent).toBe('');
  });
});

describe('Tooltip', () => {
  it('rich tooltip shows a title and a list', async () => {
    const user = userEvent.setup();
    render(
      <Tooltip title="Cancel the merge?" items={['Your choices are discarded.', 'Nothing is committed.']}>
        <Button>Cancel</Button>
      </Tooltip>,
    );
    await user.tab();
    const tip = await screen.findByRole('tooltip');
    expect(tip.className).toContain('ge-tooltip--rich');
    expect(tip.querySelectorAll('li')).toHaveLength(2);
    expect(tip.textContent).toContain('Cancel the merge?');
  });

  it('static bubble renders for previews', () => {
    render(<TooltipBubble content="Press to close" />);
    expect(screen.getByText('Press to close').className).toContain('ge-tooltip--static');
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('closes when the trigger loses focus', async () => {
    const user = userEvent.setup();
    render(
      <>
        <IconButton icon="x" label="Close" hint="Press to close" />
        <Button>Next</Button>
      </>,
    );
    await user.tab();
    expect(await screen.findByRole('tooltip')).toBeTruthy();
    await act(async () => {
      await user.tab();
    });
    expect(screen.queryByText('Press to close')).toBeNull();
  });
});
