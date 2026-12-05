import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Autocomplete, Checkbox, ListBox, ListBoxSection, Option, Radio, RadioGroup, SearchField, Select, TextArea, TextField, useFilter } from '../src/index';

describe('text fields', () => {
  it('labels inputs and reports errors', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <>
        <TextField label="File name" description="Lowercase, no spaces." onChange={onChange} />
        <TextField label="Invalid" isInvalid errorMessage="A file name cannot end with a slash." defaultValue="x/" />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'File name' });
    expect(input.className).toContain('ge-input--h36');
    expect(input.getAttribute('aria-describedby')).toBeTruthy();
    await user.type(input, 'deploy.md');
    expect(onChange).toHaveBeenLastCalledWith('deploy.md');
    const invalid = screen.getByRole('textbox', { name: 'Invalid' });
    expect(invalid.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('A file name cannot end with a slash.')).toBeTruthy();
  });

  it('textarea has its caption as name and board height', () => {
    render(<TextArea label="Commit message" height={84} defaultValue="Explain the freeze" />);
    const area = screen.getByRole('textbox', { name: 'Commit message' });
    expect(area.tagName).toBe('TEXTAREA');
    expect(area.style.height).toBe('84px');
  });
});

describe('SearchField', () => {
  it('has a (visually hidden) accessible name, a placeholder and clears on Escape', async () => {
    const user = userEvent.setup();
    render(<SearchField variant="palette" label="Search pages and headings" shortcut="Esc" />);
    const box = screen.getByRole('searchbox', { name: 'Search pages and headings' });
    expect(box.getAttribute('placeholder')).toBe('Search pages and headings');
    expect(box.closest('.ge-search--palette')!.querySelector('kbd')!.textContent).toBe('Esc');
    await user.type(box, 'depl');
    expect((box as HTMLInputElement).value).toBe('depl');
    await user.keyboard('{Escape}');
    expect((box as HTMLInputElement).value).toBe('');
  });

  it.each(['filter', 'compact', 'large'] as const)('renders the %s variant with its icon', (variant) => {
    const { container } = render(<SearchField variant={variant} label="Filter pages" />);
    const icon = container.querySelector('svg')!;
    expect(icon.getAttribute('data-icon')).toBe(variant === 'filter' ? 'funnel' : 'search');
    expect(icon.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('Checkbox and Radio', () => {
  it('checkbox toggles with Space and keeps its label', async () => {
    const user = userEvent.setup();
    function Signed() {
      const [on, setOn] = useState(false);
      return (
        <Checkbox isSelected={on} onChange={setOn}>
          Add Signed-off-by
        </Checkbox>
      );
    }
    render(<Signed />);
    const box = screen.getByRole('checkbox', { name: 'Add Signed-off-by' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await user.tab();
    await user.keyboard(' ');
    expect(box.checked).toBe(true);
  });

  it('merge tones and indeterminate state', () => {
    const { container } = render(
      <>
        <Checkbox tone="mine" size={15} defaultSelected>
          Use mine
        </Checkbox>
        <Checkbox isIndeterminate>Some files</Checkbox>
      </>,
    );
    expect(container.querySelector('.ge-checkbox--mine')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Some files' }) as HTMLInputElement).indeterminate).toBe(true);
  });

  it('radio group is labelled and arrow keys move the selection', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <RadioGroup label="You have 4 uncommitted changes" defaultValue="carry" onChange={onChange}>
        <Radio value="carry">Take them to the new branch</Radio>
        <Radio value="stash" description="Nothing is lost.">
          Stash them here
        </Radio>
      </RadioGroup>,
    );
    expect(screen.getByRole('radiogroup', { name: 'You have 4 uncommitted changes' })).toBeTruthy();
    const carry = screen.getByRole('radio', { name: 'Take them to the new branch' }) as HTMLInputElement;
    expect(carry.checked).toBe(true);
    await user.tab();
    await user.keyboard('{ArrowDown}');
    expect(onChange).toHaveBeenCalledWith('stash');
    expect((screen.getByRole('radio', { name: /Stash them here/ }) as HTMLInputElement).checked).toBe(true);
  });
});

describe('Select', () => {
  it('is a listbox button showing the selected value', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Select
        aria-label="Sort pages"
        defaultSelectedKey="alpha"
        onSelectionChange={onChange}
        options={[
          { id: 'alpha', label: 'Alphabetical' },
          { id: 'recent', label: 'Recently edited' },
        ]}
      />,
    );
    const button = screen.getByRole('button', { name: /Alphabetical/ });
    expect(button.getAttribute('aria-haspopup')).toBe('listbox');
    await user.click(button);
    const list = await screen.findByRole('listbox');
    expect(list).toBeTruthy();
    await user.click(screen.getByRole('option', { name: 'Recently edited' }));
    expect(onChange).toHaveBeenCalledWith('recent');
    await waitFor(() => expect(screen.getByRole('button', { name: /Recently edited/ })).toBeTruthy());
  });

  it('keeps a section title that comes back further down as a group of its own', async () => {
    // Regression: the groups of A, B, A shared the key and collection id of A, and React warned about the duplicate.
    const user = userEvent.setup();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(
        <Select
          aria-label="Model"
          defaultSelectedKey="a2"
          options={[
            { id: 'a1', label: 'Claude Sonnet 5.5', section: 'Anthropic' },
            { id: 'b1', label: 'GPT-6', section: 'Codex' },
            { id: 'a2', label: 'Claude Opus 5.5', section: 'Anthropic' },
          ]}
        />,
      );
      await user.click(screen.getByRole('button', { name: /Claude Opus 5.5/ }));
      const groups = within(await screen.findByRole('listbox')).getAllByRole('group');
      expect(groups.map((g) => [g.querySelector('.ge-listbox-section__header')?.textContent, within(g).getAllByRole('option').length])).toEqual([
        ['Anthropic', 1],
        ['Codex', 1],
        ['Anthropic', 1],
      ]);
      expect(within(groups[2]!).getByRole('option', { name: 'Claude Opus 5.5' }).getAttribute('aria-selected')).toBe('true');
      expect(errors.mock.calls.filter((c) => /same key|duplicate/i.test(String(c[0])))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('ListBox', () => {
  const branches = ['docs/deploy-guide', 'main', 'docs/glossary'];

  it('options are selectable rows with sections and keyboard navigation', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <ListBox aria-label="Branches" selectionMode="single" onSelectionChange={(keys) => onSelect([...(keys as Set<string>)])}>
        <ListBoxSection title="Local branches" note="3 branches">
          {branches.map((b) => (
            <Option key={b} id={b} icon="git-branch" mono meta="↑0 ↓0">
              {b}
            </Option>
          ))}
        </ListBoxSection>
      </ListBox>,
    );
    const list = screen.getByRole('listbox', { name: 'Branches' });
    expect(screen.getByText('3 branches')).toBeTruthy();
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options[0]!.className).toContain('ge-option--branch');
    await user.tab();
    expect(list.contains(document.activeElement)).toBe(true);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onSelect).toHaveBeenLastCalledWith(['main']);
    expect(screen.getByRole('option', { name: /main/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows the ↵ hint on the active result and accepts render-function icons', () => {
    render(
      <ListBox aria-label="Results" selectionMode="single" defaultSelectedKeys={['deploy']}>
        <Option
          id="deploy"
          density="result"
          textValue="Deploy to production"
          enterHint
          icon={({ isSelected }) => <span data-testid="dot">{String(isSelected)}</span>}
        >
          Deploy to production
        </Option>
        <Option id="steps" density="result" enterHint>
          Deploy steps
        </Option>
      </ListBox>,
    );
    const [first, second] = screen.getAllByRole('option');
    expect(first!.querySelector('kbd')!.textContent).toBe('↵');
    expect(second!.querySelector('kbd')).toBeNull();
    expect(screen.getByTestId('dot').textContent).toBe('true');
  });

  it('filters through Autocomplete while the caret stays in the search field', async () => {
    const user = userEvent.setup();
    function Picker() {
      const { contains } = useFilter({ sensitivity: 'base' });
      return (
        <Autocomplete filter={contains}>
          <SearchField label="Find a branch" />
          <ListBox aria-label="Branches" selectionMode="single">
            {branches.map((b) => (
              <Option key={b} id={b}>
                {b}
              </Option>
            ))}
          </ListBox>
        </Autocomplete>
      );
    }
    render(<Picker />);
    const box = screen.getByRole('searchbox', { name: 'Find a branch' });
    await user.type(box, 'docs');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['docs/deploy-guide', 'docs/glossary']);
    expect(document.activeElement).toBe(box);
  });
});
