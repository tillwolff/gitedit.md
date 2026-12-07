import { useState, type ReactNode } from 'react';
import { Button, Icon, Spinner } from '@gitedit/ui';
import { RepoNotice, noticeFromError, type RepoNoticeState } from '../../dialogs/repo/RepoNotice';
import { useObservable, useServices } from '../../services/context';
import type { UpdateService } from '../../services/types';
import { RestartToUpdateDialog } from '../../shell/UpdateEntry';
import { isBetaVersion, updateStatusLine } from './model';
import { SettingRow, SettingsSectionFrame, SwitchRow } from './rows';

/**
 * Updates (desktop, D-35; not on a board): the running version and what the updater is doing (up to date, checking,
 * downloading with its percentage, ready, installing, or why the last attempt failed), "Check now", and once a newer
 * version is downloaded "Restart to update" and "What's new" (its release notes on the website). When installing
 * failed, "Open the installer" runs the downloaded installer by hand; when downloading failed (a network that blocks or
 * changes the download), "Download version … from the website" opens its installer there to install by hand. "Check
 * for updates automatically" (default on) checks at start and every few hours. GitEdit.md Beta (D-41) says that it updates to new betas only; betas have no
 * release notes, so no "What's new". A copy from the Microsoft Store (D-53) says that the Store updates it, without
 * "Check for updates automatically". Settings lists this section only with `app.updates`.
 */
export function UpdatesSection() {
  const updates = useServices().app.updates;
  return updates ? <UpdatesFrame updates={updates} /> : <UpdatesFrameShell store={false} />;
}

function UpdatesFrame({ updates }: { readonly updates: UpdateService }) {
  const view = useObservable(updates.state);
  return (
    <UpdatesFrameShell store={view?.unsupportedReason === 'store'}>
      <UpdateRows updates={updates} />
    </UpdatesFrameShell>
  );
}

function UpdatesFrameShell({ store, children }: { readonly store: boolean; readonly children?: ReactNode }) {
  return (
    <SettingsSectionFrame
      id="updates"
      title="Updates"
      lead={`New versions of GitEdit come from ${store ? 'the Microsoft Store' : 'its website'}. Updating keeps your settings and repositories as they are.`}
    >
      {children}
    </SettingsSectionFrame>
  );
}

function UpdateRows({ updates }: { readonly updates: UpdateService }) {
  const services = useServices();
  const view = useObservable(updates.state);
  const [failure, setFailure] = useState<RepoNoticeState | null>(null);
  const [confirm, setConfirm] = useState(false);
  const run = (work: () => Promise<unknown>) => {
    setFailure(null);
    work().catch((err: unknown) => setFailure(noticeFromError(err, {})));
  };

  if (!view) {
    return <SettingRow title="GitEdit" description="Asking for the update status…" />;
  }
  const status = updateStatusLine(view, services.app.info.now());
  const busy = view.phase === 'checking' || view.phase === 'downloading' || view.phase === 'installing';
  const notes = view.available?.releaseNotesUrl ?? null;
  // The download failed: the installer on the website is the way out (a network that blocks or changes the download).
  const byHand = view.phase === 'idle' && view.error ? (view.available?.downloadUrl ?? null) : null;
  // A Microsoft Store copy has nothing to check: the Store updates it (D-53).
  const control =
    view.unsupportedReason === 'store' ? undefined : view.phase === 'ready' ? (
      <Button size={32} variant="primary" aria-haspopup="dialog" hint="Press to restart GitEdit with the new version" onPress={() => setConfirm(true)}>
        Restart to update
      </Button>
    ) : (
      <Button size={32} hint="Press to check for a new version now" isDisabled={!view.supported || busy} onPress={() => run(() => updates.check())}>
        Check now
      </Button>
    );

  return (
    <>
      <SettingRow title={`GitEdit ${view.currentVersion}`} control={control}>
        <div
          className={`ge-settings-update__status${status.kind === 'warning' ? ' ge-settings-update__status--warning' : ''}`}
          data-testid="settings-update-status"
          aria-live="polite"
        >
          {status.kind === 'busy' ? (
            <Spinner size={13} />
          ) : (
            <Icon name={status.kind === 'warning' ? 'alert-triangle' : status.kind === 'ready' ? 'download' : 'check'} size={13} strokeWidth={2.2} />
          )}
          <span>{status.text}</span>
        </div>
        {isBetaVersion(view.currentVersion) ? (
          <p className="ge-settings-update__channel" data-testid="settings-update-channel">
            This is the beta. It updates to each new beta, never to a released version. The released GitEdit installs next to it from the website.
          </p>
        ) : null}
        {notes || byHand || (view.error && view.installerReady) ? (
          <div className="ge-settings-update__actions">
            {notes ? (
              <Button
                variant="link"
                size={24}
                className="ge-settings-update__link"
                hint={`Press to read what is new in version ${view.available?.version ?? ''} on the website`}
                onPress={() => run(() => services.system.openExternal(notes))}
              >
                What’s new in {view.available?.version}
              </Button>
            ) : null}
            {byHand ? (
              <Button
                variant="link"
                size={24}
                className="ge-settings-update__link"
                hint={`Press to download the installer of version ${view.available?.version ?? ''} from the website`}
                onPress={() => run(() => services.system.openExternal(byHand))}
              >
                Download version {view.available?.version} from the website
              </Button>
            ) : null}
            {view.error && view.installerReady ? (
              <Button
                variant="link"
                size={24}
                className="ge-settings-update__link"
                hint="Press to run the downloaded installer yourself"
                onPress={() => run(() => updates.openInstaller())}
              >
                Open the installer
              </Button>
            ) : null}
          </div>
        ) : null}
        {failure ? (
          <div className="ge-settings-update__failure">
            <RepoNotice notice={failure} onDismiss={() => setFailure(null)} />
          </div>
        ) : null}
      </SettingRow>
      {view.unsupportedReason === 'store' ? null : (
        <SwitchRow
          title="Check for updates automatically"
          description="At start and every few hours GitEdit asks its website for the newest version and downloads it in the background. The request carries nothing about you or your pages."
          isSelected={view.automatic}
          isDisabled={!view.supported}
          onChange={(on) => run(() => updates.setAutomatic(on))}
        />
      )}
      <RestartToUpdateDialog view={view} isOpen={confirm} onOpenChange={setConfirm} onConfirm={() => run(() => updates.install())} />
    </>
  );
}
