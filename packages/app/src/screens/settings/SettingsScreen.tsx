import { useState, type ComponentType } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { Button, ConfirmDialog } from '@gitedit/ui';
import { RepoNotice, noticeFromError } from '../../dialogs/repo/RepoNotice';
import { navigate, routeForPath, sectionOfDialog, SETTINGS_SECTIONS, type SettingsAiTab, type SettingsDialog, type SettingsSection } from '../../router';
import { useObservable, useServices } from '../../services/context';
import { AccountsSection } from './AccountsSection';
import { AddLanguageDialog } from './AddLanguageDialog';
import { AiActivityDialog, AiSection } from './AiSection';
import { WebAiSection } from '../../web/WebAiSection';
import { repositoryHome, settingsBackTarget } from './backTarget';
import { ChecksSection } from './ChecksSection';
import { GitSection } from './GitSection';
import { SECTION_TITLES } from './model';
import { PersonalWordsDialog } from './PersonalWordsDialog';
import { SettingsErrorContext } from './rows';
import { AppearanceSection, ChangesSection, DiagramsSection, EditingSection } from './sections';
import { SpellingSection } from './SpellingSection';
import { UpdatesSection } from './UpdatesSection';
import { VersionSection } from './VersionSection';
import './settings.css';

const SECTIONS: Readonly<Record<SettingsSection, ComponentType>> = {
  appearance: AppearanceSection,
  editing: EditingSection,
  spelling: SpellingSection,
  checks: ChecksSection,
  changes: ChangesSection,
  diagrams: DiagramsSection,
  git: GitSection,
  accounts: AccountsSection,
  ai: AiSection,
  updates: UpdatesSection,
  version: VersionSection,
};

/**
 * Settings (Settings board v29; REQUIREMENTS §12 user layer): a 64px header with Back (to the screen Settings was
 * opened from: the page when a repository is open, else Welcome), the section list on the left (h1, `aria-current`
 * on the section on screen, the footnote and "Reset all settings…") and one section on the right. The section and the
 * Spelling dialogs are in the URL (`#/settings?section=git`, `&dialog=add-language|words`); a dialog shows over the
 * Spelling section. Changes apply at once. The header is a window drag area on the desktop frame (`.ge-titlebar`).
 * The Git section is listed only when the shell runs a git program (`app.gitProgram`; not in a web shell), the Updates
 * section only when the shell updates itself (`app.updates`, desktop).
 */
export function SettingsScreen({
  section,
  dialog,
  tab = null,
}: {
  readonly section: SettingsSection | null;
  readonly dialog: SettingsDialog | null;
  readonly tab?: SettingsAiTab | null;
}) {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const recentPages = useObservable(services.search.recentPages);
  const [failure, setFailure] = useState<unknown>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  // A change that could not be applied (shown above the section until dismissed or another section opens).
  const report = (err: unknown) => setFailure(() => err);
  // Git only where the shell runs a git program (desktop; `app.gitProgram`), Updates only where it updates itself
  // (`app.updates`). A hidden section opens Appearance.
  const sections = SETTINGS_SECTIONS.filter(
    (s) => (s !== 'git' || services.app.gitProgram !== undefined) && (s !== 'updates' || services.app.updates !== undefined),
  );
  const requested: SettingsSection = dialog !== null ? sectionOfDialog(dialog) : (section ?? 'appearance');
  const current: SettingsSection = sections.includes(requested) ? requested : 'appearance';
  const Section = SECTIONS[current];

  const goBack = () => {
    const recent = recentPages[0];
    navigate(settingsBackTarget(repo?.id ?? null, recent ? routeForPath(recent.path) : repositoryHome(services.workspace.tree.get())));
  };
  const show = (s: SettingsSection) => {
    setFailure(null);
    navigate({ screen: 'settings', section: s }, { replace: true });
  };
  const closeDialog = () =>
    navigate({ screen: 'settings', section: dialog !== null ? sectionOfDialog(dialog) : current, ...(tab ? { tab } : {}) }, { replace: true });
  const reset = () => {
    setFailure(null);
    services.settings.reset().catch(report);
  };

  return (
    <div className="ge-settings" data-testid="screen-settings">
      <header className="ge-settings__header ge-titlebar ge-titlebar--end">
        <Button variant="ghost" icon="arrow-left" iconSize={16} className="ge-settings__back" hint="Press to go back" onPress={goBack}>
          Back
        </Button>
      </header>
      <div className="ge-settings__scroll">
        <div className="ge-settings__columns">
          <div className="ge-settings__aside">
            <h1 className="ge-settings__title">Settings</h1>
            <nav aria-label="Settings sections">
              <ul className="ge-settings-nav">
                {sections.map((s) => (
                  <li key={s}>
                    <AriaButton className="ge-settings-nav__item" aria-current={s === current ? 'page' : undefined} onPress={() => show(s)}>
                      {SECTION_TITLES[s]}
                    </AriaButton>
                  </li>
                ))}
              </ul>
            </nav>
            <p className="ge-settings__footnote">
              Changes apply at once and stay on this computer. Only the files marked Shared in the repository, under Checks, reach everyone else.
            </p>
            <Button
              variant="link"
              className="ge-settings__reset"
              aria-haspopup="dialog"
              hint="Press to put this computer’s settings back to their defaults. Files in repositories do not change."
              onPress={() => setConfirmReset(true)}
            >
              Reset all settings…
            </Button>
          </div>
          <div className="ge-settings__content">
            {failure !== null ? (
              <div className="ge-settings__failure">
                <RepoNotice notice={noticeFromError(failure, {})} onDismiss={() => setFailure(null)} />
              </div>
            ) : null}
            <SettingsErrorContext.Provider value={report}>
              {current === 'ai' ? services.app.info.shell === 'web' ? <WebAiSection /> : <AiSection tab={tab ?? 'chat'} /> : <Section key={current} />}
            </SettingsErrorContext.Provider>
          </div>
        </div>
      </div>
      {dialog === 'add-language' ? <AddLanguageDialog onClose={closeDialog} /> : null}
      {dialog === 'words' ? <PersonalWordsDialog onClose={closeDialog} /> : null}
      {dialog === 'ai-activity' ? <AiActivityDialog onClose={closeDialog} /> : null}
      <ConfirmDialog
        isOpen={confirmReset}
        onOpenChange={setConfirmReset}
        title="Reset all settings?"
        confirmLabel="Reset settings"
        destructive
        onConfirm={reset}
      >
        The settings on this computer go back to their defaults. Your dictionary, downloaded dictionaries, the Checks settings of each repository and the files
        in repositories stay as they are.
      </ConfirmDialog>
    </div>
  );
}
