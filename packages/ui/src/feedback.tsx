import type { CSSProperties, ReactNode } from 'react';
import {
  Button as AriaButton,
  DropZone as AriaDropZone,
  ProgressBar as AriaProgressBar,
  Text,
  UNSTABLE_Toast as AriaToast,
  UNSTABLE_ToastContent as AriaToastContent,
  UNSTABLE_ToastQueue as AriaToastQueue,
  UNSTABLE_ToastRegion as AriaToastRegion,
  type DropZoneProps as AriaDropZoneProps,
} from 'react-aria-components';
import { IconTile } from './badges';
import { Icon, type IconName } from './icons';
import { Button, IconButton } from './primitives';
import { cx } from './util';

/**
 * Progress, banners, alerts, toasts, empty states. Colour only for warnings (`#9A6700` family) and errors
 * (`#CF222E` family); everything else is black and white.
 */

// ---------------------------------------------------------------------------------------------------- progress

export interface ProgressBarProps {
  /** Accessible name ("Conflicts resolved"). Visible when `showLabel`. */
  readonly label: string;
  readonly value?: number;
  readonly minValue?: number;
  readonly maxValue?: number;
  /** Text read out instead of a percentage ("1 of 3"). */
  readonly valueLabel?: string;
  readonly isIndeterminate?: boolean;
  readonly showLabel?: boolean;
  readonly style?: CSSProperties;
}

/** Merge progress: 6 h, r3, track `#E3E3E3`, fill `#0A0A0A` (`role="progressbar"` with `aria-valuenow`). */
export function ProgressBar({ label, value = 0, minValue = 0, maxValue = 100, valueLabel, isIndeterminate, showLabel, style }: ProgressBarProps) {
  return (
    <AriaProgressBar
      aria-label={label}
      value={value}
      minValue={minValue}
      maxValue={maxValue}
      {...(valueLabel ? { valueLabel } : {})}
      {...(isIndeterminate ? { isIndeterminate } : {})}
      className="ge-progress-bar"
      style={style}
    >
      {({ percentage }) => (
        <>
          {showLabel ? (
            <span className="ge-progress-bar__caption">
              <span>{label}</span>
              <span>{valueLabel ?? `${Math.round(percentage ?? 0)}%`}</span>
            </span>
          ) : null}
          <span className={cx('ge-progress-bar__track', isIndeterminate && 'is-indeterminate')}>
            <span className="ge-progress-bar__fill" style={isIndeterminate ? undefined : { width: `${percentage ?? 0}%` }} />
          </span>
        </>
      )}
    </AriaProgressBar>
  );
}

/**
 * Indeterminate spinner (not designed): a 1.5px ink ring with a gap, rotating; `role="progressbar"`. `still`: the ring
 * does not turn, for progress that shows while the user types or draws ("Saving…" on a slow disk, D-36): while anything
 * animates, the browser draws every frame and shows each keystroke a frame later (about 8 ms in dev:web).
 */
export function Spinner({ size = 14, label = 'Loading', still = false }: { readonly size?: number; readonly label?: string; readonly still?: boolean }) {
  return (
    <AriaProgressBar aria-label={label} isIndeterminate className={cx('ge-spinner', still && 'is-still')}>
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" />
        <path d="M8 1.75a6.25 6.25 0 0 1 6.25 6.25" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </AriaProgressBar>
  );
}

// ---------------------------------------------------------------------------------------------------- banners and alerts

export interface BannerProps {
  /**
   * `warning` (Source "changed on disk"): 48 h, `#FFF8C5`, bottom border `#EAC54F`, alert-circle 17 `#9A6700`,
   * `role="alert"`. `inverse` (History time travel): 52 h, `#0A0A0A`, white 13px, secondary `#BDBDBD`, `role="status"`.
   * `danger` (not designed: errors that block the screen): the warning layout in the error red family. `neutral` (the
   * web app's demo repository, WebEditorDemo): the warning layout in grey, `role="status"`.
   */
  readonly variant?: 'warning' | 'inverse' | 'danger' | 'neutral';
  readonly icon?: IconName;
  /** Bold lead ("deploy.md changed on disk."). */
  readonly title?: ReactNode;
  readonly children?: ReactNode;
  /** Buttons on the right (gap 12). */
  readonly actions?: ReactNode;
  readonly role?: 'alert' | 'status';
}

/** Full-width bar between a header and the content. */
export function Banner({ variant = 'warning', icon, title, children, actions, role }: BannerProps) {
  const defaultIcon: IconName = variant === 'inverse' ? 'history' : 'alert-circle';
  return (
    <div role={role ?? (variant === 'inverse' || variant === 'neutral' ? 'status' : 'alert')} className={`ge-banner-bar ge-banner-bar--${variant}`}>
      <Icon name={icon ?? defaultIcon} size={17} strokeWidth={1.9} className="ge-banner-bar__icon" />
      <span className="ge-banner-bar__message">
        {title !== undefined ? <strong className="ge-banner-bar__title">{title}</strong> : null}
        {title !== undefined && children !== undefined ? ' ' : null}
        {children}
      </span>
      {actions !== undefined ? <span className="ge-banner-bar__actions">{actions}</span> : null}
    </div>
  );
}

/**
 * Boxed alert (MergeStart "main is protected."): 1px `#EAC54F`, r12, `#FFF8C5`, padding 14 16, gap 12, icon 16
 * `#9A6700`, text 13/1.5 `#262626`. `danger` uses the error family (not designed).
 */
export function Callout({
  tone = 'warning',
  icon = 'lock',
  title,
  children,
  label,
}: {
  readonly tone?: 'warning' | 'danger';
  readonly icon?: IconName;
  readonly title?: ReactNode;
  readonly children: ReactNode;
  /** Region name (`<section aria-label>`), e.g. "Protected branch". */
  readonly label: string;
}) {
  return (
    <section aria-label={label} className={`ge-callout-box ge-callout-box--${tone}`}>
      <Icon name={icon} size={16} strokeWidth={2} className="ge-callout-box__icon" />
      <div className="ge-callout-box__text">
        {title !== undefined ? <strong>{title}</strong> : null}
        {title !== undefined ? ' ' : null}
        {children}
      </div>
    </section>
  );
}

export type MarkdownAlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';
const ALERT_META: Record<MarkdownAlertKind, { title: string; icon: IconName }> = {
  note: { title: 'Note', icon: 'info' },
  tip: { title: 'Tip', icon: 'info' },
  important: { title: 'Important', icon: 'alert-circle' },
  warning: { title: 'Warning', icon: 'alert-triangle' },
  caution: { title: 'Caution', icon: 'alert-circle' },
};

/**
 * GitHub alert as rendered on the boards (FR-MD-02): 3px left bar, padding 8 16, title 14/600 with icon 16, body
 * 15/1.6 `#262626`, `role="note"`. Only Warning is drawn (`#9A6700`). Under the colour rule note/tip/important stay
 * black and white (ink bar); caution is an error (`#CF222E`). `compact` is the Source preview size (13/14px).
 */
export function MarkdownAlert({
  kind,
  title,
  children,
  compact,
}: {
  readonly kind: MarkdownAlertKind;
  readonly title?: ReactNode;
  readonly children: ReactNode;
  readonly compact?: boolean;
}) {
  const meta = ALERT_META[kind];
  return (
    <div role="note" className={cx('ge-md-alert', `ge-md-alert--${kind}`, compact && 'is-compact')}>
      <div className="ge-md-alert__title">
        <Icon name={meta.icon} size={compact ? 15 : 16} strokeWidth={1.9} />
        {title ?? meta.title}
      </div>
      <div className="ge-md-alert__body">{children}</div>
    </div>
  );
}

/** Info note (MergeStart): info 15 + 12.5/1.5 `#595959`, gap 10. */
export function InfoNote({ children, icon = 'info' }: { readonly children: ReactNode; readonly icon?: IconName }) {
  return (
    <p className="ge-info-note">
      <Icon name={icon} size={15} strokeWidth={1.9} />
      <span>{children}</span>
    </p>
  );
}

// ---------------------------------------------------------------------------------------------------- toasts

export interface ToastContent {
  readonly title: string;
  readonly description?: string;
  /** `error` adds a red alert icon (the only colour). */
  readonly tone?: 'neutral' | 'error' | 'success';
  readonly action?: { readonly label: string; readonly onAction: () => void };
  /** A second way on, shown after {@link ToastContent.action} (a guide that offers two, e.g. rebase or merge). */
  readonly secondaryAction?: { readonly label: string; readonly onAction: () => void };
}

/** A toast queue. Create one per app (`new ToastQueue()`), render a {@link ToastRegion}, call `queue.add(...)`. */
export class ToastQueue extends AriaToastQueue<ToastContent> {
  constructor() {
    super({ maxVisibleToasts: 3 });
  }
  /**
   * Shows a toast; neutral and success toasts close after 5 s, errors stay until dismissed. `onClose` runs when it
   * closes (dismissed, its action, the timeout or `close()`; not on `clear()`).
   */
  show(content: ToastContent, options: { readonly onClose?: () => void } = {}): string {
    return this.add(content, { ...options, ...(content.tone === 'error' ? {} : { timeout: 5000 }) });
  }
}

/**
 * Toasts (not designed; built from the inverse surface the boards use for tooltips and the time-travel banner):
 * bottom-centre above the status bar (top-centre while a dialog is open, so they never cover its footer buttons),
 * `#0A0A0A` r10, white 13px, description `#BDBDBD`, shadow tooltip. A landmark
 * region (F6) with `role="alert"` toasts; each has a "Press to dismiss" close button.
 */
export function ToastRegion({ queue }: { readonly queue: ToastQueue }) {
  return (
    <AriaToastRegion queue={queue} className="ge-toast-region">
      {({ toast }) => (
        <AriaToast toast={toast} className="ge-toast">
          <ToastBody content={toast.content} close={() => queue.close(toast.key)} />
        </AriaToast>
      )}
    </AriaToastRegion>
  );
}

function ToastBody({ content, close, isStatic }: { readonly content: ToastContent; readonly close: () => void; readonly isStatic?: boolean }) {
  const icon = content.tone === 'error' ? 'alert-circle' : content.tone === 'success' ? 'check' : null;
  const Body = isStatic ? 'div' : AriaToastContent;
  return (
    <>
      {icon ? <Icon name={icon} size={16} strokeWidth={2} className={`ge-toast__icon ge-toast__icon--${content.tone}`} /> : null}
      <Body className="ge-toast__content">
        {isStatic ? (
          <span className="ge-toast__title">{content.title}</span>
        ) : (
          <Text slot="title" className="ge-toast__title">
            {content.title}
          </Text>
        )}
        {content.description !== undefined ? (
          isStatic ? (
            <span className="ge-toast__description">{content.description}</span>
          ) : (
            <Text slot="description" className="ge-toast__description">
              {content.description}
            </Text>
          )
        ) : null}
      </Body>
      {[content.action, content.secondaryAction].map((a, i) =>
        a ? (
          <Button
            key={i}
            variant="on-dark"
            size={28}
            onPress={() => {
              a.onAction();
              close();
            }}
          >
            {a.label}
          </Button>
        ) : null,
      )}
      <IconButton
        icon="x"
        size={24}
        iconSize={14}
        appearance="on-dark"
        label="Dismiss"
        hint="Press to dismiss"
        {...(isStatic ? { onPress: close } : { slot: 'close' })}
      />
    </>
  );
}

/** Static toast for the gallery (not announced, not queued). */
export function ToastView({ content }: { readonly content: ToastContent }) {
  return (
    <div className="ge-toast ge-toast--static">
      <ToastBody content={content} close={() => {}} isStatic />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- empty states

/**
 * Empty state message. `inline` (PageTree "No pages match this filter.": 13/1.5 `#595959`, margin 12) or `picker`
 * (BranchPicker/QuickOpen: 13.5px, padding 28 12 12 / 22 12 10).
 */
export function EmptyState({
  children,
  variant = 'inline',
  action,
}: {
  readonly children: ReactNode;
  readonly variant?: 'inline' | 'picker';
  readonly action?: ReactNode;
}) {
  return (
    <div className={`ge-empty ge-empty--${variant}`}>
      <p className="ge-empty__message">{children}</p>
      {action}
    </div>
  );
}

/**
 * The single "create" choice under an empty result (BranchPicker "Create branch …", QuickOpen "Create page …"):
 * full width, `#EFEFEF` (drawn active because it is the only choice), r9. `tile` puts the plus in a black 30px tile
 * (QuickOpen, 48 h); otherwise a bare plus (BranchPicker, 44 h).
 */
export function EmptyStateAction({ children, onPress, tile }: { readonly children: ReactNode; readonly onPress: () => void; readonly tile?: boolean }) {
  return (
    <AriaButton className={cx('ge-empty-action', tile && 'has-tile')} onPress={onPress}>
      {tile ? <IconTile icon="plus" inverse /> : <Icon name="plus" size={15} strokeWidth={2.2} />}
      <span>{children}</span>
    </AriaButton>
  );
}

export interface DropZoneProps extends Omit<AriaDropZoneProps, 'className' | 'style' | 'children'> {
  readonly children: ReactNode;
  readonly icon?: IconName;
  readonly height?: number;
}

/** Welcome drop zone: 96 h, 1.5px dashed `#D6D6D6`, r14, 13.5 `#595959`, upload 18 + text centred; ink border on drop target. */
export function DropZone({ children, icon = 'upload', height = 96, ...rest }: DropZoneProps) {
  return (
    <AriaDropZone {...rest} className="ge-drop-zone" style={{ height }}>
      <Icon name={icon} size={18} strokeWidth={1.8} />
      <Text slot="label">{children}</Text>
    </AriaDropZone>
  );
}
