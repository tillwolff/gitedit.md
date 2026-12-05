import { useEffect, useState } from 'react';
import { MIN_GIT_VERSION } from '@gitedit/git';
import { isGitEditError } from '@gitedit/platform';
import { Button, Icon } from '@gitedit/ui';
import { RepoNotice, noticeFromError, type RepoNoticeState } from '../../dialogs/repo/RepoNotice';
import { useObservable, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import type { GitProgramService } from '../../services/types';
import { chosenGitUnusable, gitStatusLine, shortVersion } from './model';
import { SettingRow, SettingsSectionFrame } from './rows';

/**
 * Git (Settings board; IMPLEMENTATION 3.7 "Finding git"): the git program in use (`app.gitProgram`: path, version,
 * found automatically or chosen by you) and the minimum version (`MIN_GIT_VERSION`, D-11). "Choose…" opens the native
 * file dialog in the desktop app; the host checks the file (named git, runs as git, new enough) before it keeps and
 * uses it, and a file it refuses shows why under the row (`GIT_NOT_FOUND` / `GIT_TOO_OLD`). "Use the git found
 * automatically" forgets the choice. Both apply without a restart. Settings hides this section in shells without
 * `app.gitProgram` (web).
 */
export function GitSection() {
  const program = useServices().app.gitProgram;
  return (
    <SettingsSectionFrame id="git" title="Git" lead="GitEdit runs the git program installed on this computer, for every repository.">
      {program ? <GitProgramRow program={program} /> : null}
    </SettingsSectionFrame>
  );
}

/** Why a chosen file was refused (or another failure), shown under the row until dismissed. */
function failureNotice(err: unknown): RepoNoticeState {
  // The host's sentence names the file or the version; the guide's own text speaks of a missing git.
  if (isGitEditError(err, 'GIT_NOT_FOUND')) return { tone: 'error', title: 'This file cannot be used', message: err.message };
  if (isGitEditError(err, 'GIT_TOO_OLD')) return { tone: 'error', title: describeError(err).title, message: err.message };
  return noticeFromError(err, {});
}

function GitProgramRow({ program }: { readonly program: GitProgramService }) {
  const view = useObservable(program.state);
  const [unknown, setUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RepoNoticeState | null>(null);
  const min = shortVersion(MIN_GIT_VERSION);

  // Ask again whenever the section opens: git may have been installed or updated meanwhile.
  useEffect(() => {
    let alive = true;
    program.refresh().then(
      () => {
        if (alive) setUnknown(false);
      },
      () => {
        if (alive) setUnknown(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [program]);

  const run = (work: () => Promise<unknown>) => {
    setFailure(null);
    setBusy(true);
    work()
      .catch((err: unknown) => setFailure(failureNotice(err)))
      .finally(() => setBusy(false));
  };

  const status = view ? gitStatusLine(view) : null;
  const pathText = view ? (view.inUse?.path ?? 'No git found') : unknown ? 'Not known in this window' : 'Looking for git…';
  const backToAutomatic =
    view && view.chosenPath !== null ? (
      <Button
        variant="link"
        size={24}
        className="ge-settings-git__automatic"
        hint="Press to forget the chosen git and use the one found automatically"
        isDisabled={busy}
        onPress={() => run(() => program.resetToAutomatic())}
      >
        Use the git found automatically
      </Button>
    ) : null;

  return (
    <SettingRow title="Git program" description={`Needs git ${min} or newer. Choose another one if the found git is too old or not the one you use.`}>
      <div className="ge-settings-git">
        <div className="ge-settings-git__path" data-testid="settings-git-path" title={view?.inUse?.path ?? undefined}>
          {pathText}
        </div>
        <Button size={32} hint="Press to choose the git program" isDisabled={busy} onPress={() => run(() => program.choose())}>
          Choose…
        </Button>
      </div>
      {status ? (
        <div className={`ge-settings-git__status${status.kind === 'in-use' ? '' : ' ge-settings-git__status--warning'}`} data-testid="settings-git-status">
          <Icon name={status.kind === 'in-use' ? 'check' : 'alert-triangle'} size={13} strokeWidth={2.2} />
          <span>
            {status.kind === 'in-use' ? (
              <>
                {status.label}
                {' · '}
                <span className="ge-settings-code">git {status.version}</span>
              </>
            ) : status.kind === 'too-old' ? (
              <>
                <span className="ge-settings-code">git {status.version}</span> is too old. GitEdit needs git {min} or newer.
              </>
            ) : (
              <>git was not found on this computer. Install git {min} or newer.</>
            )}
          </span>
        </div>
      ) : null}
      {view && chosenGitUnusable(view) ? (
        <div className="ge-settings-git__status ge-settings-git__status--warning" data-testid="settings-git-unusable">
          <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
          <span>
            The git you chose cannot be used any more (<span className="ge-settings-code">{view.chosenPath}</span>)
            {view.inUse ? ', so GitEdit uses the one found automatically.' : '.'}
          </span>
        </div>
      ) : null}
      {backToAutomatic ? <div className="ge-settings-git__actions">{backToAutomatic}</div> : null}
      {failure ? (
        <div className="ge-settings-git__failure">
          <RepoNotice notice={failure} onDismiss={() => setFailure(null)} />
        </div>
      ) : null}
    </SettingRow>
  );
}
