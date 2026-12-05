import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  Button,
  ConfirmDialog,
  ContextMenu,
  DialogBody,
  DialogFooter,
  DialogHeader,
  IconButton,
  Menu,
  MenuItem,
  MenuSection,
  MenuSeparator,
  MenuTrigger,
  Modal,
  SubmenuTrigger,
} from '../src/index';

function PageMenu({ onAction }: { onAction: (k: string) => void }) {
  return (
    <MenuTrigger>
      <IconButton icon="more-horizontal" label="More page actions" hint="Press to see more page actions" />
      <Menu aria-label="Page actions" placement="bottom end" onAction={(k) => onAction(String(k))}>
        <MenuItem id="source" icon="code" shortcut="Ctrl /">
          Edit Markdown source
        </MenuItem>
        <MenuItem id="history" icon="history">
          Page history
        </MenuItem>
        <MenuSeparator />
        <MenuItem id="delete" icon="trash" shortcut="Del" destructive>
          Delete page…
        </MenuItem>
      </Menu>
    </MenuTrigger>
  );
}

describe('Menu', () => {
  it('opens from its trigger with the keyboard and runs actions', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(<PageMenu onAction={onAction} />);
    const trigger = screen.getByRole('button', { name: 'More page actions' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('true');
    await user.tab();
    await user.keyboard('{Enter}');
    // Inside a MenuTrigger react-aria labels the menu by its trigger (aria-labelledby wins over aria-label).
    const menu = await screen.findByRole('menu', { name: 'More page actions' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const items = screen.getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['Edit Markdown sourceCtrl /', 'Page history', 'Delete page…Del']);
    expect(screen.getAllByRole('separator')).toHaveLength(1);
    const shortcut = items[0]!.querySelector('kbd')!;
    expect(shortcut.textContent).toBe('Ctrl /');
    expect(items[0]!.getAttribute('aria-describedby')).toContain(shortcut.id);
    expect(items[2]!.className).toContain('ge-menu-item--destructive');
    expect(menu.className).toContain('ge-menu-list--header');
    // Keyboard focus inside positioned popovers needs layout (happy-dom has none): covered by the Playwright test.
    await user.click(items[1]!);
    expect(onAction).toHaveBeenCalledWith('history');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Escape and returns focus', async () => {
    const user = userEvent.setup();
    render(<PageMenu onAction={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'More page actions' }));
    await screen.findByRole('menu');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More page actions' }));
  });

  it('supports arrow keys, typeahead, two-line items, sections and context density', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <Menu inline aria-label="Page actions for Testing" density="context" onAction={(k) => onAction(String(k))}>
        <MenuSection title="Create">
          <MenuItem id="new" icon="file-plus">
            New page
          </MenuItem>
          <MenuItem id="child" icon="folder-page" description="Turns testing.md into testing/README.md">
            New child page
          </MenuItem>
        </MenuSection>
        <MenuItem id="rename" icon="pencil">
          Rename
        </MenuItem>
      </Menu>,
    );
    const menu = screen.getByRole('menu', { name: 'Page actions for Testing' });
    expect(menu.className).toContain('ge-menu-list--context');
    expect(screen.getByText('Create')).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /New child page/ }).className).toContain('ge-menu-item--two-line');
    await user.tab();
    await waitFor(() => expect(document.activeElement?.textContent).toBe('New page'));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement?.textContent).toContain('New child page');
    await user.keyboard('r');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Rename'));
    await user.keyboard('{Enter}');
    expect(onAction).toHaveBeenCalledWith('rename');
  });

  it('opens a submenu from its item', async () => {
    const user = userEvent.setup();
    render(
      <MenuTrigger>
        <Button>Insert</Button>
        <Menu aria-label="Insert block">
          <MenuItem id="quote" icon="quote">
            Quote
          </MenuItem>
          <SubmenuTrigger>
            <MenuItem id="diagram" icon="flow">
              Diagram
            </MenuItem>
            <Menu aria-label="Diagram types">
              <MenuItem id="mermaid">Mermaid</MenuItem>
            </Menu>
          </SubmenuTrigger>
        </Menu>
      </MenuTrigger>,
    );
    await user.click(screen.getByRole('button', { name: 'Insert' }));
    await screen.findByRole('menu', { name: 'Insert' });
    const diagram = screen.getByRole('menuitem', { name: 'Diagram' });
    expect(diagram.getAttribute('aria-haspopup')).toBe('menu');
    expect(diagram.querySelector('.ge-menu-item__chevron')).toBeTruthy();
    await user.click(diagram);
    expect(await screen.findByRole('menu', { name: 'Diagram' })).toBeTruthy();
  });

  it('context menu opens at the pointer and from Shift+F10', async () => {
    const user = userEvent.setup();
    render(
      <ContextMenu
        menu={(o) => (
          <Menu aria-label="Page actions for Testing" density="context" {...o}>
            <MenuItem id="rename">Rename</MenuItem>
          </Menu>
        )}
      >
        {({ isOpen, targetProps }) => (
          <button type="button" data-testid="row" data-open={isOpen} {...targetProps}>
            Testing
          </button>
        )}
      </ContextMenu>,
    );
    const row = screen.getByTestId('row');
    await user.pointer({ keys: '[MouseRight]', target: row });
    expect(await screen.findByRole('menu', { name: 'Page actions for Testing' })).toBeTruthy();
    expect(row.getAttribute('data-open')).toBe('true');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    row.focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    expect(await screen.findByRole('menu')).toBeTruthy();
  });
});

describe('Modal', () => {
  function Picker({ onClose }: { onClose?: () => void }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onPress={() => setOpen(true)}>Open branch…</Button>
        <Modal
          isOpen={open}
          onOpenChange={(o) => {
            setOpen(o);
            if (!o) onClose?.();
          }}
          width={580}
        >
          <DialogHeader title="Open branch" />
          <DialogBody>
            <input aria-label="Find a branch" />
          </DialogBody>
          <DialogFooter>
            <Button size={36} slot="close">
              Cancel
            </Button>
          </DialogFooter>
        </Modal>
      </>
    );
  }

  it('is a labelled modal dialog that traps focus and closes on Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Picker onClose={onClose} />);
    const trigger = screen.getByRole('button', { name: 'Open branch…' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Open branch' });
    expect(dialog.className).toContain('ge-dialog-panel');
    expect(dialog.closest('.ge-modal-scrim')).toBeTruthy();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    for (let i = 0; i < 5; i++) await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes from the header close button ("Press to close")', async () => {
    const user = userEvent.setup();
    render(<Picker />);
    await user.click(screen.getByRole('button', { name: 'Open branch…' }));
    await screen.findByRole('dialog');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('ConfirmDialog is an alertdialog that confirms or cancels', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    function Confirm() {
      const [open, setOpen] = useState(true);
      return (
        <ConfirmDialog isOpen={open} onOpenChange={setOpen} title="Delete “Testing”?" confirmLabel="Delete page" destructive onConfirm={onConfirm}>
          The file is deleted from the working tree.
        </ConfirmDialog>
      );
    }
    render(<Confirm />);
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete “Testing”?' });
    expect(dialog.textContent).toContain('The file is deleted');
    const del = screen.getByRole('button', { name: 'Delete page' });
    expect(del.className).toContain('ge-button--danger');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.click(del);
    expect(onConfirm).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});
