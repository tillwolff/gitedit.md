import { useState, type ReactNode } from 'react';
import { isGitEditError } from '@gitedit/platform';
import { Button, Icon, IconButton } from '@gitedit/ui';
import { RepoNotice, noticeFromError, type RepoNoticeState } from '../../dialogs/repo/RepoNotice';
import { CHECKS_FILE_PATHS } from '../../services/checksFiles';
import { blocksSecrets } from '../../services/commitChecks';
import { useObservable, useServices } from '../../services/context';
import { plural } from '../../services/format';
import type { ChecksFileKind, ChecksFileView } from '../../services/types';
import { Code, ScopeTag, SettingRow, SettingsSectionFrame, SwitchRow, useSettingsAction } from './rows';
import { DesktopInviteTrigger } from '../../web/DesktopInvite';

/** Problems of a checks file listed under its row; more are summed up in one line. */
const SHOWN_PROBLEMS = 3;

/**
 * Checks (Settings board): settings of the repository that is open. "Check links to other websites" is the
 * per-repository network opt-in kept on this computer (`checks.externalLinks`, FR-CHECK-11); "Stop commits with a
 * possible secret" is `commit.block` of `checks.json` (F32, D-55: `checks.setCommitBlock`); the repository's own
 * settings are files in it, shared when committed (`.gitedit/checks.json`, `.gitedit/dictionary.txt`): each row shows
 * the file (the project dictionary with its word count, `checks.json` with what the checks cannot use) and opens it in
 * the app the computer uses for it, creating a missing one first (`checks.files`, `checks.openFile`). Without a
 * repository the section says so.
 */
export function ChecksSection() {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const externalLinks = useObservable(services.checks.externalLinks);
  const files = useObservable(services.checks.files);
  const run = useSettingsAction();

  if (!repo) {
    return (
      <SettingsSectionFrame id="checks" title="Checks" lead="Checks run only when you ask for them.">
        <div role="note" className="ge-settings-note">
          <Icon name="info" size={15} strokeWidth={1.9} />
          <span>Open a repository to change its checks.</span>
        </div>
      </SettingsSectionFrame>
    );
  }

  return (
    <SettingsSectionFrame
      id="checks"
      title="Checks"
      lead={
        <>
          For the repository that is open, <span className="ge-settings-code ge-settings-code--lead">{repo.displayName}</span>. Checks run when you ask for
          them, and on the pages you commit. Some settings stay on this computer; the others are files in the repository, shared with everyone when you commit
          them.
        </>
      }
    >
      {services.app.info.shell === 'web' ? (
        // Browsers do not let a page ask other websites (WebDesktopInvite `links`).
        <SwitchRow
          title="Check links to other websites"
          tag={<ScopeTag scope="computer" />}
          description="In the desktop app. Links between your pages, images and diagrams are still checked here."
          isSelected={false}
          isDisabled
          onChange={() => {}}
        >
          <DesktopInviteTrigger feature="links">
            {(open) => (
              <Button variant="link" size={30} hint="Press to see why links to other websites are checked in the desktop app" onPress={open}>
                Why not here?
              </Button>
            )}
          </DesktopInviteTrigger>
        </SwitchRow>
      ) : (
        <SwitchRow
          title="Check links to other websites"
          tag={<ScopeTag scope="computer" />}
          description="Run checks then asks each linked website whether the link still works. Off by default, and only for this repository."
          isSelected={externalLinks}
          onChange={(on) => run(services.checks.setExternalLinks(on))}
        />
      )}
      <SwitchRow
        title="Stop commits with a possible secret"
        tag={<ScopeTag scope="repository" />}
        description="The pages you commit are checked first. When this is on, a possible secret or an unresolved conflict stops the commit until it is fixed; when it is off, the checks only warn."
        isSelected={blocksSecrets(files?.config.commitBlock ?? [])}
        // Unknown until the file was read.
        isDisabled={!files}
        onChange={(on) => run(services.checks.setCommitBlock(on))}
      />
      <ChecksFileRow
        kind="config"
        title="Repository settings"
        description="Rules, terminology and ignored paths for everyone working in this repository."
        view={files?.config ?? null}
      />
      <ChecksFileRow
        kind="dictionary"
        title="Project dictionary"
        description="Words that count as correct on every page of this repository, for everyone working in it."
        view={files?.dictionary ?? null}
        words={files?.dictionary.words}
      />
    </SettingsSectionFrame>
  );
}

/** Why "Open file" / "Create file" (`title`: could not be opened) or "Show in folder" failed, under the row until dismissed. */
function failureNotice(err: unknown, title: string): RepoNoticeState {
  // The shell's sentence says why (no app for the file, the file is gone or is a link).
  if (isGitEditError(err, 'UNSUPPORTED', 'NOT_FOUND', 'PERMISSION_DENIED')) return { tone: 'error', title, message: err.message };
  return noticeFromError(err, {});
}

/**
 * One shared file of the repository: its path, then its word count (project dictionary) or "N problems in this file"
 * in the warning colour with the first problems as the hint; "Open file" ("Create file" while it does not exist) and,
 * for a file that exists, "Show in folder". `view` is `null` until the file was read.
 */
function ChecksFileRow({
  kind,
  title,
  description,
  view,
  words,
}: {
  readonly kind: ChecksFileKind;
  readonly title: string;
  readonly description: string;
  readonly view: ChecksFileView | null;
  readonly words?: number | undefined;
}) {
  const services = useServices();
  const open = services.checks.openFile;
  const canReveal = services.app.info.capabilities.revealInFileManager;
  const path = CHECKS_FILE_PATHS[kind];
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RepoNoticeState | null>(null);

  const act = (work: () => Promise<unknown>, failedTitle: string) => {
    setFailure(null);
    setBusy(true);
    work()
      .catch((err: unknown) => setFailure(failureNotice(err, failedTitle)))
      .finally(() => setBusy(false));
  };

  const problems = view?.problems ?? [];
  let status: ReactNode = null;
  if (view && !view.exists) status = <span>Not created yet</span>;
  else if (problems.length > 0)
    status = (
      <span className="ge-settings-row__file-warning" data-testid={`settings-checks-${kind}-problems`}>
        <Icon name="alert-triangle" size={13} strokeWidth={2.2} />
        {plural(problems.length, 'problem')} in this file
      </span>
    );
  else if (view && words !== undefined) status = <span className="ge-settings-count">{plural(words, 'word')}</span>;

  const fileLine = (
    <span className="ge-settings-row__file" data-testid={`settings-checks-${kind}-file`}>
      <Code>{path}</Code>
      {status ? <> · {status}</> : null}
    </span>
  );

  const hint =
    problems.length > 0 ? (
      <ul className="ge-settings-row__problems" aria-label={`Problems in ${path}`}>
        {problems.slice(0, SHOWN_PROBLEMS).map((p, i) => (
          <li key={i}>
            {p.line !== null ? `Line ${p.line}: ` : ''}
            {p.message}
          </li>
        ))}
        {problems.length > SHOWN_PROBLEMS ? <li>{plural(problems.length - SHOWN_PROBLEMS, 'more problem')}.</li> : null}
      </ul>
    ) : null;

  const exists = view?.exists === true;
  const control =
    open || (exists && canReveal) ? (
      <div className="ge-settings-row__actions">
        {exists && canReveal ? (
          <IconButton
            icon="folder"
            appearance="outlined"
            label={`Show ${path} in its folder`}
            hint="Press to show the file in its folder"
            isDisabled={busy}
            onPress={() => act(() => services.system.revealInFileManager(path), 'The file could not be shown')}
          />
        ) : null}
        {open ? (
          <Button
            size={32}
            hint={view && !view.exists ? `Press to create ${path} and open it` : `Press to open ${path}`}
            // Unknown until the file was read: the label would change under the pointer.
            isDisabled={busy || !view}
            onPress={() => act(() => open(kind), 'The file could not be opened')}
          >
            {view && !view.exists ? 'Create file' : 'Open file'}
          </Button>
        ) : null}
      </div>
    ) : null;

  return (
    <SettingRow
      title={title}
      tag={<ScopeTag scope="repository" />}
      description={
        <>
          {description}
          {fileLine}
          {hint}
        </>
      }
      control={control}
    >
      {failure ? (
        <div className="ge-settings-row__failure">
          <RepoNotice notice={failure} onDismiss={() => setFailure(null)} />
        </div>
      ) : null}
    </SettingRow>
  );
}
