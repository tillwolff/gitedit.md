import type { ReactNode } from 'react';
import { Dialog as AriaDialog, Heading, Modal as AriaModal, ModalOverlay } from 'react-aria-components';
import { IconButton, type PressHint } from '@gitedit/ui';
import type { PageDiffView } from '../../services/types';
import { PageDiffPanel } from '../../diff-views/PageDiffPanel';
import './compare.css';

/**
 * Compare-and-decide dialogs (D-28; NFR-05 "Recover unsaved changes", FR-REPO-09 "This page changed on disk"). Not on
 * a board; built from the dialog style of `@gitedit/ui` (scrim, border, radius 14, dialog shadow) and the diff views:
 *
 * - {@link CompareDialog}: an almost full-window modal (24px from the window edges, like the diagram editor) with a
 *   title, a short description, an optional list on the left (`aside`), the comparison, and the decisions in the
 *   footer. Escape and the close button call `onDismiss` ("decide later": nothing changes).
 * - {@link ComparePanes}: two arbitrary panes side by side with column labels (left = the older / own version, right
 *   = the other one). The diagram side puts the two exported images in them.
 * - {@link PageDiffCompare}: a page's rendered and source diff (`PageDiffView`, from `pages.diffTexts` or
 *   `pages.draftDiff`), always side by side; the Rendered / Source toggle, Ignore whitespace and change navigation
 *   come from {@link PageDiffPanel}.
 */
export interface CompareDialogProps {
  /** Dialog title ("This page changed on disk", "Recover unsaved changes"). */
  readonly title: ReactNode;
  /** One or two sentences under the title: what happened and what the choices do. */
  readonly description?: ReactNode;
  /** A list next to the comparison (the recovery dialog's items); without it the comparison takes the full width. */
  readonly aside?: ReactNode;
  /** The comparison: {@link ComparePanes}, {@link PageDiffCompare} or anything else that fills the body. */
  readonly children: ReactNode;
  /** The decisions, primary last ("Keep mine", "Take disk version"; "Discard", "Restore"). */
  readonly actions: ReactNode;
  /** Left part of the footer (a note, a secondary bulk action). */
  readonly footerStart?: ReactNode;
  /** Escape, the close button: decide later. Nothing may change. */
  readonly onDismiss: () => void;
  /** Close button hint (default "Press to decide later"). */
  readonly closeHint?: PressHint;
  readonly 'data-testid'?: string;
}

export function CompareDialog({ title, description, aside, children, actions, footerStart, onDismiss, closeHint, ...rest }: CompareDialogProps) {
  return (
    <ModalOverlay
      className="ge-compare-scrim"
      isOpen
      isDismissable={false}
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <AriaModal className="ge-compare-modal">
        <AriaDialog className="ge-compare" data-testid={rest['data-testid']}>
          <header className="ge-compare__header">
            <div className="ge-compare__titles">
              <Heading slot="title" level={2} className="ge-compare__title">
                {title}
              </Heading>
              {description !== undefined ? <p className="ge-compare__description">{description}</p> : null}
            </div>
            <IconButton icon="x" iconSize={16} label="Close" hint={closeHint ?? 'Press to decide later'} onPress={onDismiss} />
          </header>
          <div className="ge-compare__main">
            {aside !== undefined ? <div className="ge-compare__aside">{aside}</div> : null}
            <div className="ge-compare__body">{children}</div>
          </div>
          <footer className="ge-compare__footer">
            <div className="ge-compare__footer-start">{footerStart}</div>
            {actions}
          </footer>
        </AriaDialog>
      </AriaModal>
    </ModalOverlay>
  );
}

/** One side of {@link ComparePanes}. */
export interface ComparePane {
  /** Column label ("On disk", "Your draft"). */
  readonly label: string;
  /** Secondary text next to the label ("saved at 14:32", "deleted"). */
  readonly detail?: string;
  /** What this side shows (an image, rendered text, an empty-state note). Scrolls by itself. */
  readonly content: ReactNode;
}

/** Two panes side by side with column labels; each pane scrolls on its own. */
export function ComparePanes({ left, right }: { readonly left: ComparePane; readonly right: ComparePane }) {
  const pane = (side: 'left' | 'right', p: ComparePane) => (
    <section className={`ge-compare-panes__pane is-${side}`} aria-label={p.label} data-testid={`compare-pane-${side}`}>
      <div className="ge-compare-panes__label">
        <span className="ge-compare-panes__name">{p.label}</span>
        {p.detail ? <span className="ge-compare-panes__detail">{p.detail}</span> : null}
      </div>
      <div className="ge-compare-panes__content">{p.content}</div>
    </section>
  );
  return (
    <div className="ge-compare-panes">
      {pane('left', left)}
      {pane('right', right)}
    </div>
  );
}

/**
 * A page diff in a compare dialog: an optional notice (how the versions relate), then the side-by-side
 * {@link PageDiffPanel} (the caller fetches with `settings.diff.ignoreWhitespace` and refetches when it changes).
 */
export function PageDiffCompare({
  diff,
  status,
  error,
  onRetry,
  notice,
}: {
  readonly diff: PageDiffView | null;
  readonly status: 'loading' | 'ready' | 'error';
  readonly error?: unknown;
  readonly onRetry?: () => void;
  readonly notice?: ReactNode;
}) {
  return (
    <div className="ge-compare-page">
      {notice ? <div className="ge-compare-page__notice">{notice}</div> : null}
      <PageDiffPanel diff={diff} status={status} error={error} {...(onRetry ? { onRetry } : {})} variant="changes" layout="split" />
    </div>
  );
}
