import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  Chip,
  DiffStat,
  HighlightedText,
  Icon,
  ICON_ALIASES,
  ICON_NAMES,
  ICONS,
  Kbd,
  KeyHint,
  KeyHintBar,
  Logo,
  MARK_PATH,
  ModePill,
  PropertyPill,
  StatusLetter,
  StatusChip,
  Badge,
  AppIcon,
  IconTile,
  RadioDot,
  StatusDot,
  ChangeDot,
  Select,
  type SelectOption,
} from '../src/index';

describe('icons', () => {
  it('renders every icon without innerHTML (Trusted Types safe), aria-hidden by default', () => {
    for (const name of ICON_NAMES) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector('svg')!;
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(svg.getAttribute('focusable')).toBe('false');
      expect(svg.children.length).toBeGreaterThan(0);
      unmount();
    }
    // The README's glyph count (icons.tsx row): update both together.
    expect(ICON_NAMES).toHaveLength(88);
    // The Checks (Problems panel, status bar) and Settings glyphs.
    expect(ICON_NAMES).toEqual(expect.arrayContaining(['x-circle', 'check-circle', 'list-checks', 'wand', 'files', 'settings', 'log-out']));
    // The AI glyphs (D-34: chat, MCP, context chips, Agent on a selection, activity).
    expect(ICON_NAMES).toEqual(
      expect.arrayContaining(['chat', 'plug', 'activity', 'text-cursor', 'select-dashed', 'diagram', 'stop', 'text-shorter', 'check-circle-thin', 'pen-line']),
    );
    // The AI providers of the model picker (D-42).
    expect(ICON_NAMES).toEqual(expect.arrayContaining(['brand-anthropic', 'brand-copilot', 'terminal']));
  });

  it('keeps the paths verbatim from the specs', () => {
    const { container } = render(<Icon name="git-branch" size={13} />);
    const svg = container.querySelector('svg')!;
    expect(svg.querySelectorAll('path, circle')).toHaveLength(4);
    expect(svg.querySelector('path')!.getAttribute('d')).toBe('M6 3v12');
    expect(svg.getAttribute('width')).toBe('13');
    expect(svg.getAttribute('stroke-width')).toBe('2');
  });

  it('resolves spec aliases to the same glyph', () => {
    for (const [alias, target] of Object.entries(ICON_ALIASES)) expect(ICONS[alias as keyof typeof ICONS]).toBe(ICONS[target as keyof typeof ICONS]);
  });

  it('scales non-square glyphs by height and supports a label', () => {
    const { container } = render(<Icon name="grip" size={16} label="Drag handle" />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('width')).toBe('12');
    expect(screen.getByRole('img', { name: 'Drag handle' })).toBe(svg);
  });

  it('renders the dashed asset folder and the filled more icon', () => {
    const { container } = render(
      <>
        <Icon name="folder-dashed" />
        <Icon name="more-horizontal" />
      </>,
    );
    const [dashed, more] = Array.from(container.querySelectorAll('svg'));
    expect(dashed!.getAttribute('stroke-dasharray')).toBe('2.5 2.5');
    expect(more!.getAttribute('fill')).toBe('currentColor');
    expect(more!.getAttribute('stroke')).toBeNull();
  });
});

describe('brand', () => {
  it('logo is one image named GitEdit.md: the mark and the wordmark at 2/3 of its size', () => {
    const { container } = render(<Logo size={30} />);
    const img = screen.getByRole('img', { name: 'GitEdit.md' });
    expect(img.textContent).toBe('GitEdit.md');
    expect(container.querySelector('path')!.getAttribute('d')).toBe(MARK_PATH);
    expect((img.querySelector('span') as HTMLElement).style.fontSize).toBe('20px');
  });

  it('the mark is logo proposal 18: one path, the page with its folded corner and ".md" cut out (D-44)', () => {
    // The page outline starts at the top-left corner; the folded corner is its own closed triangle.
    expect(MARK_PATH.startsWith('M7 1.5L15.5 1.5L15.5 6')).toBe(true);
    expect(MARK_PATH).toContain('M17 1.5L22.5 7L17 7Z');
    // The page, the folded corner, and the cut-out ".md": the dot, the m, the d and its counter (six closed contours).
    expect(MARK_PATH.match(/Z/g)).toHaveLength(6);
    expect(MARK_PATH).toMatch(/^[MLQCZ\d .-]+$/);
  });

  it('app icon is the black page with a white ".md" and fold, inverted for dark, with a banner for the beta (D-51)', () => {
    render(<AppIcon size={96} label="GitEdit.md" />);
    const icon = screen.getByRole('img', { name: 'GitEdit.md' });
    expect(icon.getAttribute('width')).toBe('96');
    expect([...icon.querySelectorAll('path')].map((p) => p.getAttribute('fill'))).toEqual(['#FFFFFF', '#0A0A0A']);
    expect(icon.querySelectorAll('path')[1]!.getAttribute('d')).toBe(MARK_PATH);
    expect(icon.querySelector('rect')).toBeNull();
    render(<AppIcon size={96} dark label="GitEdit.md dark" />);
    expect([...screen.getByRole('img', { name: 'GitEdit.md dark' }).querySelectorAll(':scope > path')].map((p) => p.getAttribute('fill'))).toEqual([
      '#0A0A0A',
      '#FFFFFF',
    ]);
    render(<AppIcon size={96} beta label="GitEdit.md Beta" />);
    const beta = screen.getByRole('img', { name: 'GitEdit.md Beta' });
    const banner = beta.querySelector('rect')!;
    expect(banner.getAttribute('fill')).toBe('#E8590C');
    expect(banner.getAttribute('clip-path')).toBe(`url(#${beta.querySelector('clipPath')!.id})`);
  });
});

describe('status and badges', () => {
  it('status letters carry their name (FR-TREE-10)', () => {
    render(
      <>
        <StatusLetter status="M" />
        <StatusLetter status="A" />
        <StatusLetter status="D" />
        <StatusLetter status="R" />
        <StatusLetter status="U" />
        <StatusLetter status="C" />
      </>,
    );
    for (const name of ['Modified', 'Added', 'Deleted', 'Renamed', 'Conflicted', 'Copied']) expect(screen.getByRole('img', { name })).toBeTruthy();
    expect(screen.getByTitle('Modified').textContent).toBe('M');
    expect(screen.getByTitle('Modified').className).toContain('ge-status--M');
  });

  it('diff counts use the typographic minus and read out in words', () => {
    const { container } = render(<DiffStat added={18} removed={3} variant="header" />);
    expect(container.querySelector('.ge-diffstat__del')!.textContent).toBe('−3');
    expect(container.querySelector('.ge-diffstat__visual')!.getAttribute('aria-hidden')).toBe('true');
    expect(container.textContent).toContain('18 lines added, 3 lines removed');
  });

  it('highlights matched ranges in a mark', () => {
    const { container } = render(<HighlightedText text="Roll back a deploy" ranges={[[12, 16]]} />);
    const marks = container.querySelectorAll('mark');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe('depl');
    expect(container.textContent).toBe('Roll back a deploy');
  });

  it('chips, pills and badges render their board variants', () => {
    const onClose = vi.fn();
    const { container } = render(
      <>
        <Chip icon="git-branch">main</Chip>
        <Chip variant="label">Current</Chip>
        <StatusChip tone="danger">1 of 2 conflicts left</StatusChip>
        <Badge variant="head">HEAD</Badge>
        <PropertyPill name="owner">Platform team</PropertyPill>
        <ModePill icon="code" closeLabel="Close source" closeHint="Press to close the source" onClose={onClose}>
          Markdown source
        </ModePill>
      </>,
    );
    expect(container.querySelector('.ge-chip--mono svg')).toBeTruthy();
    expect(screen.getByText('Current').className).toContain('ge-chip--label');
    expect(screen.getByText('1 of 2 conflicts left').className).toContain('ge-chip--danger');
    expect(screen.getByText('HEAD').className).toContain('ge-solid-badge--head');
    expect(screen.getByText('owner').className).toContain('ge-property-pill__key');
    screen.getByRole('button', { name: 'Close source' }).click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('dots, tiles and radio dots are decorative unless labelled', () => {
    const { container } = render(
      <>
        <StatusDot />
        <StatusDot label="Changed by Chat, not committed yet" ai />
        <ChangeDot />
        <IconTile icon="page" />
        <RadioDot selected />
      </>,
    );
    expect(screen.getByRole('img', { name: 'Changed by Chat, not committed yet' }).className).toContain('is-ai');
    expect(screen.getByRole('img', { name: 'Contains changes' })).toBeTruthy();
    expect(container.querySelector('.ge-icon-tile')!.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('.ge-radio-dot.is-selected')).toBeTruthy();
  });
});

describe('keys', () => {
  it('renders Kbd variants and hint bars', () => {
    const { container } = render(
      <KeyHintBar end="3 results">
        <KeyHint keys="↑↓">Navigate</KeyHint>
        <KeyHint keys={['Ctrl', 'P']}>Quick open</KeyHint>
      </KeyHintBar>,
    );
    expect(container.querySelectorAll('kbd')).toHaveLength(3);
    expect(container.textContent).toContain('3 results');
    render(<Kbd variant="onDark">Ctrl O</Kbd>);
    expect(screen.getByText('Ctrl O').className).toBe('ge-kbd ge-kbd--onDark');
  });
});

describe('Select value (the button)', () => {
  // The AI model picker (D-42): GPT-6 comes from two providers, so each GPT-6 carries its provider's mark.
  const models: readonly SelectOption[] = [
    { id: 'anthropic:claude-opus-5-5', label: 'Claude Opus 5.5', section: 'Anthropic' },
    { id: 'copilot:gpt-6', label: 'GPT-6', mark: 'brand-copilot', markLabel: 'GitHub Copilot', section: 'GitHub Copilot' },
    { id: 'codex:gpt-6', label: 'GPT-6', mark: 'terminal', markLabel: 'Codex', section: 'Codex' },
  ];
  // The button's name is the value followed by the Select's label.
  const button = (label: string) => screen.getByRole('button', { name: new RegExp(`${label}$`) });
  const value = (label: string) => button(label).querySelector('.ge-select__value')!;

  it('shows the label in .ge-select__text and the mark with its meaning after it, in a list with sections', async () => {
    const user = userEvent.setup();
    render(<Select aria-label="Model" options={models} defaultSelectedKey="codex:gpt-6" />);
    const v = value('Model');
    // One path for every value: the text (which ends in an ellipsis when narrowed), then the mark (which never shrinks).
    expect([...v.children].map((c) => c.className)).toEqual(['ge-select__text', 'ge-select__mark']);
    expect(v.querySelector('.ge-select__text')!.textContent).toBe('GPT-6');
    expect(v.querySelector('.ge-select__mark svg')).toBeTruthy();
    expect(v.querySelector('.ge-select__mark .ge-visually-hidden')!.textContent).toBe(' · Codex');
    expect(v.querySelector('.ge-select__mark')!.getAttribute('title')).toBe('Codex');
    // The option's own row (with its check mark) is not copied into the button.
    expect(v.querySelector('.ge-select__label')).toBeNull();
    expect(v.querySelectorAll('svg')).toHaveLength(1);

    await user.click(button('Model'));
    await user.click(await screen.findByRole('option', { name: 'GPT-6 · GitHub Copilot' }));
    await waitFor(() => expect(value('Model').querySelector('.ge-select__mark .ge-visually-hidden')!.textContent).toBe(' · GitHub Copilot'));
    expect(value('Model').querySelector('.ge-select__text')!.textContent).toBe('GPT-6');

    await user.click(button('Model'));
    await user.click(await screen.findByRole('option', { name: 'Claude Opus 5.5' }));
    await waitFor(() => expect(value('Model').querySelector('.ge-select__text')!.textContent).toBe('Claude Opus 5.5'));
    expect(value('Model').querySelector('.ge-select__mark')).toBeNull();
  });

  it('shows a plain label the same way in a list without sections, and the placeholder before a choice', () => {
    render(
      <>
        <Select
          aria-label="Sort pages"
          defaultSelectedKey="recent"
          options={[
            { id: 'alpha', label: 'Alphabetical' },
            { id: 'recent', label: 'Recently edited' },
          ]}
        />
        <Select aria-label="Language" placeholder="Choose a language" options={[{ id: 'ts', label: 'TypeScript' }]} />
      </>,
    );
    const sort = value('Sort pages');
    expect([...sort.children].map((c) => c.className)).toEqual(['ge-select__text']);
    expect(sort.textContent).toBe('Recently edited');
    // The label itself, not the option's row (its label box and check mark) copied into the button.
    expect(sort.querySelector('.ge-select__label, svg')).toBeNull();
    expect(value('Language').querySelector('.ge-select__text')!.textContent).toBe('Choose a language');
  });
});
