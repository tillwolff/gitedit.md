import type { CSSProperties, ReactNode } from 'react';
import {
  Dialog as AriaDialog,
  DialogTrigger as AriaDialogTrigger,
  Heading,
  Modal as AriaModal,
  ModalOverlay,
  type DialogTriggerProps,
} from 'react-aria-components';
import { Button, IconButton } from './primitives';
import type { PressHint } from './tooltip';
import { cx } from './util';

/**
 * Modal dialogs (BranchPicker 580, CommitPicker 820, MergeStart 580, QuickOpen 640).
 * Scrim `rgba(10,10,10,0.30)` over the whole window (status bar included). Panel: 1px `#D6D6D6`, radius 14, white,
 * shadow `0 24px 72px rgba(0,0,0,0.22), 0 2px 8px rgba(0,0,0,0.08)`, centred horizontally, ~108px from the top.
 * Header 56 (`0 12px 0 20px`, h2 15/600, close button 32 "Press to close"); footer 64 (`0 16px 0 20px`, top border,
 * key hints left, buttons right, gap 10–14). Focus is trapped and restored; Escape and a scrim click close it
 * (react-aria `ModalOverlay`), and the rest of the app is inert.
 */

export interface ModalProps {
  readonly isOpen?: boolean;
  readonly defaultOpen?: boolean;
  readonly onOpenChange?: (isOpen: boolean) => void;
  /** Close on scrim click (default true). Escape always closes unless `isKeyboardDismissDisabled`. */
  readonly isDismissable?: boolean;
  readonly isKeyboardDismissDisabled?: boolean;
  /** Panel width in px (default 580), or a CSS length for a window-sized dialog (`min(1240px, 100%)`). */
  readonly width?: number | string;
  /** Distance from the top of the window in px (default 108). */
  readonly top?: number;
  readonly role?: 'dialog' | 'alertdialog';
  /** Needed when the dialog has no {@link DialogHeader} title. */
  readonly 'aria-label'?: string;
  readonly className?: string;
  readonly children: ReactNode | ((o: { readonly close: () => void }) => ReactNode);
}

/** Scrim + modal + dialog in one. Controlled (`isOpen`) or inside a {@link DialogTrigger}. */
export function Modal({
  isOpen,
  defaultOpen,
  onOpenChange,
  isDismissable = true,
  isKeyboardDismissDisabled,
  width = 580,
  top = 108,
  role,
  className,
  children,
  ...aria
}: ModalProps) {
  return (
    <ModalOverlay
      className="ge-modal-scrim"
      isDismissable={isDismissable}
      {...(isKeyboardDismissDisabled !== undefined ? { isKeyboardDismissDisabled } : {})}
      {...(isOpen !== undefined ? { isOpen } : {})}
      {...(defaultOpen !== undefined ? { defaultOpen } : {})}
      {...(onOpenChange ? { onOpenChange } : {})}
      style={{ '--ge-dialog-top': `${top}px` } as CSSProperties}
    >
      <AriaModal className="ge-modal" style={{ width }}>
        <AriaDialog className={cx('ge-dialog-panel', className)} {...(role ? { role } : {})} {...aria}>
          {children}
        </AriaDialog>
      </AriaModal>
    </ModalOverlay>
  );
}

/** Wires a trigger button to a {@link Modal}: `<DialogTrigger><Button/><Modal>…</Modal></DialogTrigger>`. */
export function DialogTrigger(props: DialogTriggerProps) {
  return <AriaDialogTrigger {...props} />;
}

/**
 * Dialog header: 56 h, title (`aria-labelledby` is wired automatically), optional extra content (BranchPicker "Now on
 * docs/deploy-guide"), close button. Inside a {@link Modal} the close button closes the dialog by itself.
 */
export function DialogHeader({
  title,
  children,
  closeLabel = 'Close',
  closeHint = 'Press to close',
  onClose,
  hideClose,
}: {
  readonly title: ReactNode;
  readonly children?: ReactNode;
  readonly closeLabel?: string;
  readonly closeHint?: PressHint;
  /** Extra close handler (static previews; inside a Modal the dialog closes itself). */
  readonly onClose?: () => void;
  readonly hideClose?: boolean;
}) {
  return (
    <div className="ge-dialog-panel__header">
      <Heading slot="title" level={2} className="ge-dialog-panel__title">
        {title}
      </Heading>
      {children}
      {hideClose ? null : <IconButton slot="close" icon="x" iconSize={16} label={closeLabel} hint={closeHint} {...(onClose ? { onPress: onClose } : {})} />}
    </div>
  );
}

/** Dialog body. `padded` (MergeStart: 0 20 20, column, gap 18) or `flush` (pickers: regions bring their own padding). */
export function DialogBody({
  children,
  variant = 'padded',
  style,
}: {
  readonly children: ReactNode;
  readonly variant?: 'padded' | 'flush';
  readonly style?: CSSProperties;
}) {
  return (
    <div className={`ge-dialog-panel__body ge-dialog-panel__body--${variant}`} style={style}>
      {children}
    </div>
  );
}

/** Dialog footer: 64 h, top border; `start` (key hints, selection summary) grows on the left; buttons on the right. */
export function DialogFooter({ start, children }: { readonly start?: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="ge-dialog-panel__footer">
      {start !== undefined ? <div className="ge-dialog-panel__footer-start">{start}</div> : null}
      {children}
    </div>
  );
}

/**
 * The dialog panel without overlay and focus trap: for the gallery and for previews only (not focus-managed).
 */
export function DialogFrame({ width = 580, label, children }: { readonly width?: number; readonly label: string; readonly children: ReactNode }) {
  return (
    <section aria-label={label} className="ge-dialog-panel ge-dialog-panel--frame" style={{ width }}>
      {children}
    </section>
  );
}

export interface ConfirmDialogProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (isOpen: boolean) => void;
  readonly title: ReactNode;
  readonly children: ReactNode;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  /** Red confirm button (delete, discard). Focus starts on Cancel then. */
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly width?: number;
}

/**
 * Confirmation (`role="alertdialog"`), built from the dialog style: header (title, close), message 13.5/1.55
 * `#595959`, footer Cancel (secondary 36) + confirm (primary 36, or danger for destructive actions). Not on a board;
 * used for delete/discard flows (FR-TREE-09, FR-GIT-02).
 */
export function ConfirmDialog({
  isOpen,
  onOpenChange,
  title,
  children,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive,
  onConfirm,
  width = 440,
}: ConfirmDialogProps) {
  return (
    <Modal isOpen={isOpen} onOpenChange={onOpenChange} role="alertdialog" width={width} top={160}>
      {({ close }) => (
        <>
          <DialogHeader title={title} />
          <DialogBody>
            <div className="ge-confirm__message">{children}</div>
          </DialogBody>
          <DialogFooter>
            <Button size={36} onPress={close} autoFocus={destructive}>
              {cancelLabel}
            </Button>
            <Button
              size={36}
              variant={destructive ? 'danger' : 'primary'}
              autoFocus={!destructive}
              onPress={() => {
                onConfirm();
                close();
              }}
            >
              {confirmLabel}
            </Button>
          </DialogFooter>
        </>
      )}
    </Modal>
  );
}
