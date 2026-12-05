import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  Banner,
  Breadcrumbs,
  Button,
  Callout,
  Divider,
  DropZone,
  EmptyState,
  EmptyStateAction,
  FileRow,
  IconButton,
  InfoNote,
  MarkdownAlert,
  ProgressBar,
  Spinner,
  ToastQueue,
  ToastRegion,
  ToastView,
  TreeRow,
} from '../src/index';

describe('progress', () => {
  it('progress bar exposes value and label', () => {
    const { container } = render(<ProgressBar label="Conflicts resolved" value={1} maxValue={3} valueLabel="1 of 3 conflicts resolved" />);
    const bar = screen.getByRole('progressbar', { name: 'Conflicts resolved' });
    expect(bar.getAttribute('aria-valuenow')).toBe('1');
    expect(bar.getAttribute('aria-valuemax')).toBe('3');
    expect(bar.getAttribute('aria-valuetext')).toBe('1 of 3 conflicts resolved');
    expect((container.querySelector('.ge-progress-bar__fill') as HTMLElement).style.width).toMatch(/^33\.33/);
  });

  it('spinner is an indeterminate progressbar', () => {
    render(<Spinner label="Loading history" />);
    const spinner = screen.getByRole('progressbar', { name: 'Loading history' });
    expect(spinner.hasAttribute('aria-valuenow')).toBe(false);
    expect(spinner.classList.contains('is-still')).toBe(false);
  });

  it('a still spinner is the same progressbar without the rotation (shown while the user types, D-36)', () => {
    render(<Spinner label="Saving" still />);
    const spinner = screen.getByRole('progressbar', { name: 'Saving' });
    expect(spinner.hasAttribute('aria-valuenow')).toBe(false);
    // ui.css: `.ge-spinner.is-still svg { animation: none }`.
    expect(spinner.className).toBe('ge-spinner is-still');
  });
});

describe('banners and alerts', () => {
  it('warning banner is an alert with actions; inverse banner is a status', () => {
    render(
      <>
        <Banner title="deploy.md changed on disk." actions={<Button size={30}>Load from disk</Button>}>
          Another app saved it.
        </Banner>
        <Banner variant="inverse" title="Old version">
          · read-only
        </Banner>
      </>,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('deploy.md changed on disk. Another app saved it.');
    expect(alert.className).toContain('ge-banner-bar--warning');
    expect(screen.getByRole('status').className).toContain('ge-banner-bar--inverse');
    expect(screen.getByRole('button', { name: 'Load from disk' })).toBeTruthy();
  });

  it('callout is a named region; markdown alerts are notes with default titles', () => {
    render(
      <>
        <Callout label="Protected branch" title="main is protected.">
          Merging opens a pull request.
        </Callout>
        <MarkdownAlert kind="warning">Deploys are frozen on Fridays.</MarkdownAlert>
        <MarkdownAlert kind="caution">Data loss.</MarkdownAlert>
        <InfoNote>Nothing changes until you press Merge.</InfoNote>
      </>,
    );
    expect(screen.getByRole('region', { name: 'Protected branch' })).toBeTruthy();
    const notes = screen.getAllByRole('note');
    expect(notes[0]!.textContent).toContain('Warning');
    expect(notes[0]!.className).toContain('ge-md-alert--warning');
    expect(notes[1]!.textContent).toContain('Caution');
  });
});

describe('toasts', () => {
  it('queue shows a toast in a region and dismisses it', async () => {
    const user = userEvent.setup();
    const queue = new ToastQueue();
    render(<ToastRegion queue={queue} />);
    act(() => {
      queue.show({ title: 'Push failed', description: 'The remote has newer commits.', tone: 'error' });
    });
    const toast = await screen.findByRole('alertdialog');
    expect(toast.textContent).toContain('Push failed');
    expect(screen.getByRole('region')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByText('Push failed')).toBeNull());
  });

  it('static toast view renders the action', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<ToastView content={{ title: 'Push failed', tone: 'error', action: { label: 'Pull', onAction } }} />);
    await user.click(screen.getByRole('button', { name: 'Pull' }));
    expect(onAction).toHaveBeenCalledOnce();
  });

  it('a toast with a second action shows both, in order', async () => {
    const user = userEvent.setup();
    const rebase = vi.fn();
    const merge = vi.fn();
    render(
      <ToastView
        content={{
          title: 'Both sides have new commits',
          action: { label: 'Put my commits on top', onAction: rebase },
          secondaryAction: { label: 'Merge them', onAction: merge },
        }}
      />,
    );
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Put my commits on top', 'Merge them', '']);
    await user.click(screen.getByRole('button', { name: 'Merge them' }));
    expect([rebase.mock.calls.length, merge.mock.calls.length]).toEqual([0, 1]);
  });
});

describe('empty states and drop zone', () => {
  it('empty state with its create action', async () => {
    const user = userEvent.setup();
    const onPress = vi.fn();
    render(
      <EmptyState
        variant="picker"
        action={
          <EmptyStateAction tile onPress={onPress}>
            Create page “runbok” in guides/
          </EmptyStateAction>
        }
      >
        No page or heading matches “runbok”.
      </EmptyState>,
    );
    expect(screen.getByText('No page or heading matches “runbok”.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create page “runbok” in guides/' }));
    expect(onPress).toHaveBeenCalledOnce();
  });

  it('drop zone is labelled by its text', () => {
    const { container } = render(<DropZone onDrop={() => {}}>Drop a repository folder here</DropZone>);
    const zone = container.querySelector('.ge-drop-zone')!;
    const label = screen.getByText('Drop a repository folder here');
    // react-aria exposes the zone through a hidden button labelled by the slot="label" text.
    const labelled = zone.querySelector('[aria-labelledby]');
    expect(labelled?.getAttribute('aria-labelledby')).toContain(label.id);
  });
});

describe('navigation', () => {
  it('breadcrumbs: nav landmark, links, current page last', () => {
    render(
      <Breadcrumbs
        items={[
          { id: 'root', label: 'Platform docs', href: '#/page' },
          { id: 'guides', label: 'guides', href: '#/folder' },
          { id: 'deploy', label: 'Deploy to production' },
        ]}
      />,
    );
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(nav.querySelectorAll('li')).toHaveLength(3);
    expect(screen.getByRole('link', { name: 'Platform docs' }).getAttribute('href')).toBe('#/page');
    const current = screen.getByText('Deploy to production');
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(nav.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2);
  });

  it('dividers: vertical is decorative, horizontal is a separator', () => {
    const { container } = render(
      <>
        <Divider />
        <Divider orientation="horizontal" />
      </>,
    );
    expect(container.querySelector('.ge-divider--vertical')!.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('separator')).toBeTruthy();
  });
});

describe('tree and file rows', () => {
  it('tree row passes tree semantics through and shows status, dot, AI changes and warning', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const onAdd = vi.fn();
    render(
      <div role="tree" aria-label="Pages">
        <TreeRow
          role="treeitem"
          aria-level={1}
          aria-expanded
          depth={0}
          kind="folder"
          label="guides"
          hasChildren
          expanded
          onToggle={onToggle}
          changeDot
          tabIndex={0}
        />
        <TreeRow
          role="treeitem"
          aria-level={2}
          aria-selected
          depth={1}
          kind="page"
          label="Deploy to production"
          status="M"
          selected
          aiChanged="Claude Code"
          warning="Two files map to this page"
          contextTarget
          addHint="Press to add a page inside Deploy to production"
          onAdd={onAdd}
        />
        <TreeRow role="treeitem" aria-level={2} depth={1} kind="asset" label="pipeline.png" addHint="Press to add a page inside pipeline.png" />
      </div>,
    );
    const [folder, page, asset] = screen.getAllByRole('treeitem');
    expect(folder!.style.paddingLeft).toBe('4px');
    expect(page!.style.paddingLeft).toBe('20px');
    expect(folder!.querySelector('.ge-tree-row__chevron.is-expanded')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Contains changes' })).toBeTruthy();
    expect(page!.className).toContain('is-selected');
    expect(page!.className).toContain('is-context-target');
    expect(screen.getByRole('img', { name: 'Modified' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Changed by Claude Code, not committed yet' }).className).toContain('is-ai');
    expect(screen.getByRole('img', { name: 'Two files map to this page' })).toBeTruthy();
    await user.click(folder!.querySelector('.ge-tree-row__chevron')!);
    expect(onToggle).toHaveBeenCalledOnce();
    const add = screen.getByRole('button', { name: 'Add a page inside Deploy to production' });
    expect(add.getAttribute('tabindex')).toBe('-1');
    await user.click(add);
    expect(onAdd).toHaveBeenCalledOnce();
    expect(asset!.querySelector('.ge-tree-row__add')).toBeNull();
  });

  it('file row is a link with aria-current and an action slot', () => {
    render(
      <FileRow
        title="Deploy to production"
        path="guides/deploy.md"
        mark={{ kind: 'status', status: 'M' }}
        selected
        href="#/changes"
        action={<IconButton icon="minus" size={24} appearance="outlined" label="Unstage guides/deploy.md" hint="Press to unstage guides/deploy.md" />}
      />,
    );
    const link = screen.getByRole('link', { name: /Deploy to production/ });
    expect(link.getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: 'Unstage guides/deploy.md' })).toBeTruthy();
  });
});
