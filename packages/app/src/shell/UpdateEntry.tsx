import { useState } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { Button, ConfirmDialog, Icon, Spinner, withHint } from '@gitedit/ui';
import { navigate } from '../router';
import { useObservable, useServices } from '../services/context';
import type { UpdateService, UpdateView } from '../services/types';

/**
 * Updates in the status bar (D-35; not on a board): once a newer version is downloaded and verified, "Update to 0.9.0"
 * asks to restart into it ({@link RestartToUpdateDialog}); while it installs, "Installing 0.9.0…". When installing
 * failed, the entry shows a warning and opens Settings > Updates, which says why and offers the installer. Hidden in
 * every other state and in shells without `app.updates`.
 */
export function UpdateStatusEntry() {
  const updates = useServices().app.updates;
  return updates ? <UpdateEntry updates={updates} /> : null;
}

/**
 * The same entry in the Welcome screen's header (D-35), which has no status bar: "Update to 0.9.0" beside Settings and
 * Help, as a ghost button with the same dialog, warning and "Installing 0.9.0…".
 */
export function WelcomeUpdateEntry() {
  const updates = useServices().app.updates;
  return updates ? <WelcomeEntry updates={updates} /> : null;
}

function WelcomeEntry({ updates }: { readonly updates: UpdateService }) {
  const view = useObservable(updates.state);
  const [confirm, setConfirm] = useState(false);
  const version = view?.available?.version;
  if (!view || !version || (view.phase !== 'ready' && view.phase !== 'installing')) return null;
  if (view.phase === 'installing') {
    return (
      <span className="ge-start__update" data-testid="welcome-update" aria-live="polite">
        <Spinner size={14} label={`Installing version ${version}`} />
        {`Installing ${version}…`}
      </span>
    );
  }
  const failed = view.error !== null;
  return (
    <>
      <Button
        variant="ghost"
        icon={failed ? 'alert-triangle' : 'download'}
        className={failed ? 'ge-start__update--failed' : undefined}
        data-testid="welcome-update"
        aria-haspopup={failed ? undefined : 'dialog'}
        hint={failed ? 'Press to see in Settings why installing the update failed' : `Press to restart GitEdit with version ${version}`}
        onPress={() => (failed ? navigate({ screen: 'settings', section: 'updates' }) : setConfirm(true))}
      >
        {`Update to ${version}`}
      </Button>
      <RestartToUpdateDialog view={view} isOpen={confirm} onOpenChange={setConfirm} onConfirm={() => updates.install().catch(() => {})} />
    </>
  );
}

function UpdateEntry({ updates }: { readonly updates: UpdateService }) {
  const view = useObservable(updates.state);
  const [confirm, setConfirm] = useState(false);
  const version = view?.available?.version;
  if (!view || !version || (view.phase !== 'ready' && view.phase !== 'installing')) return null;
  if (view.phase === 'installing') {
    return (
      <span className="ge-sbar__item" data-testid="update-entry" aria-live="polite">
        <Spinner size={13} label={`Installing version ${version}`} />
        {`Installing ${version}…`}
      </span>
    );
  }
  const failed = view.error !== null;
  return (
    <>
      {withHint(
        <AriaButton
          className={`ge-sbar__btn${failed ? ' ge-sbar__warning' : ''}`}
          data-testid="update-entry"
          aria-haspopup={failed ? undefined : 'dialog'}
          onPress={() => (failed ? navigate({ screen: 'settings', section: 'updates' }) : setConfirm(true))}
        >
          <Icon name={failed ? 'alert-triangle' : 'download'} size={13} strokeWidth={2} />
          <span>{`Update to ${version}`}</span>
        </AriaButton>,
        failed ? 'Installing the update failed. Press to see why in Settings' : `Press to restart GitEdit with version ${version}`,
        'top',
      )}
      <RestartToUpdateDialog view={view} isOpen={confirm} onOpenChange={setConfirm} onConfirm={() => updates.install().catch(() => {})} />
    </>
  );
}

/**
 * "Restart to update?": the app closes its windows (pending edits are written first, D-36), the installer runs
 * and the new version opens. Running git work stops, so the text says so.
 */
export function RestartToUpdateDialog({
  view,
  isOpen,
  onOpenChange,
  onConfirm,
}: {
  readonly view: UpdateView;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}) {
  const version = view.available?.version ?? '';
  return (
    <ConfirmDialog isOpen={isOpen} onOpenChange={onOpenChange} title="Restart to update?" confirmLabel="Restart and update" onConfirm={onConfirm}>
      GitEdit closes its windows, installs version {version} and opens again. Your edits are saved to the files first. A push, pull or clone that is still
      running stops.{view.asksForPassword ? ' Installing asks for your password first.' : ''}
    </ConfirmDialog>
  );
}
