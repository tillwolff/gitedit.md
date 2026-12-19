import { Button, Callout, IconButton } from '@gitedit/ui';
import type { Route } from '../../router';
import { describeError, settingsRouteFor, type ErrorGuide, type GuidedActionId } from '../../services/errors';
import './repo-dialogs.css';

export interface RepoNoticeAction {
  readonly label: string;
  readonly run: () => void;
}

/**
 * An inline message of the repository flows (Welcome, Setup, dialogs). `info` stays black and white (`role="status"`);
 * `warning` and `error` use the warning / error colour family (`role="alert"`), the only places colour is allowed.
 */
export interface RepoNoticeState {
  readonly tone: 'info' | 'warning' | 'error';
  readonly title?: string;
  readonly message: string;
  readonly actions?: readonly RepoNoticeAction[];
}

/** Handlers for the guided actions a repository flow can run (others are not offered). */
export interface GuidedHandlers {
  readonly retry?: () => void;
  /**
   * "Open settings": gets the Settings route of the error ({@link settingsRouteFor}), which opens the section that fixes
   * it (the Git section for `GIT_NOT_FOUND` / `GIT_TOO_OLD`). Pass `navigate`.
   */
  readonly openSettings?: (route: Route) => void;
  readonly signIn?: () => void;
  /** Puts text on the clipboard: "Copy details", and "Copy the command" of a guide that needs a git setting changed. */
  readonly copyDetails?: (text: string) => void;
}

/**
 * Turns a rejection into a notice with the guided actions of its code (services/errors.ts). Only actions with a
 * handler are offered; `extra` actions (e.g. "Remove from list") come first.
 */
export function noticeFromError(err: unknown, handlers: GuidedHandlers, extra: readonly RepoNoticeAction[] = []): RepoNoticeState {
  const guide: ErrorGuide = describeError(err);
  const run: Partial<Record<GuidedActionId, (() => void) | undefined>> = {
    retry: handlers.retry,
    replan: handlers.retry,
    'open-settings': handlers.openSettings ? () => handlers.openSettings!(settingsRouteFor(guide)) : undefined,
    'sign-in': handlers.signIn,
    'copy-details': handlers.copyDetails ? () => handlers.copyDetails!(`${guide.code}: ${guide.message}`) : undefined,
  };
  const actions: RepoNoticeAction[] = [...extra];
  for (const a of guide.actions) {
    const { commands } = a;
    const fn = a.id === 'copy-commands' ? (handlers.copyDetails && commands ? () => handlers.copyDetails!(commands) : undefined) : run[a.id];
    if (fn) actions.push({ label: a.label, run: fn });
  }
  return { tone: guide.severity, title: guide.title, message: guide.message, actions };
}

/** Renders a {@link RepoNoticeState}; `onDismiss` adds the "Press to dismiss" close button. */
export function RepoNotice({ notice, onDismiss }: { readonly notice: RepoNoticeState; readonly onDismiss?: () => void }) {
  if (notice.tone === 'info') {
    return (
      <p role="status" className="ge-repo-notice ge-repo-notice--info">
        <span className="ge-repo-notice__message">{notice.message}</span>
        {notice.actions?.map((a) => (
          <Button key={a.label} variant="quiet" size={24} onPress={a.run}>
            {a.label}
          </Button>
        ))}
        {onDismiss ? <IconButton icon="x" size={20} label="Dismiss" hint="Press to dismiss this message" onPress={onDismiss} /> : null}
      </p>
    );
  }
  return (
    <div role="alert" className="ge-repo-notice">
      <Callout tone={notice.tone === 'error' ? 'danger' : 'warning'} icon="alert-circle" label={notice.title ?? 'Problem'} title={notice.title}>
        <span className="ge-repo-notice__body">
          <span className="ge-repo-notice__message">{notice.message}</span>
          {notice.actions?.length || onDismiss ? (
            <span className="ge-repo-notice__actions">
              {notice.actions?.map((a) => (
                <Button key={a.label} variant="quiet" size={24} onPress={a.run}>
                  {a.label}
                </Button>
              ))}
              {onDismiss ? (
                <Button variant="ghost" size={24} hint="Press to dismiss this message" onPress={onDismiss}>
                  Dismiss
                </Button>
              ) : null}
            </span>
          ) : null}
        </span>
      </Callout>
    </div>
  );
}
