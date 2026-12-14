import { useEffect, useRef } from 'react';
import { Button, IconButton } from '@gitedit/ui';
import { navigate } from '../../router';
import { useObservable, useServices } from '../../services/context';
import { plural } from '../../services/format';
import { languageName } from './model';
import { Code, SettingRow, SettingsSectionFrame, SwitchRow, useUserSettings } from './rows';

/**
 * Spelling (Settings board; FR-CHECK-12..15): the "Check spelling" switch (`settings.spellcheck.enabled`), the default
 * languages as chips (`settings.spellcheck.languages`, names from the dictionary catalogue) with "Add language…",
 * "My dictionary" (the personal words, `checks.personalWords`) with "Edit words…", and the "Check grammar and style"
 * switch (`settings.grammar.enabled`, FR-CHECK-22, off by default) and the "Check while typing" switch
 * (`settings.checksWhileTyping`, F31, off by default). The two dialogs have addresses
 * (`#/settings?section=spelling&dialog=add-language|words`); the screen renders them.
 */
export function SpellingSection() {
  const services = useServices();
  const { settings, update } = useUserSettings();
  const dictionaries = useObservable(services.checks.dictionaries);
  const words = useObservable(services.checks.personalWords);
  const languages = settings.spellcheck.languages;
  const chipsRef = useRef<HTMLDivElement>(null);
  // After removing a chip, the focus goes to the button now at its place: the next chip's remove button, else
  // "Add language…" (the removed button is gone, and the focus would fall back to the page).
  const focusAfterRemove = useRef<{ readonly index: number; readonly from: readonly string[] } | null>(null);

  useEffect(() => {
    const pending = focusAfterRemove.current;
    if (pending === null || pending.from === languages) return;
    focusAfterRemove.current = null;
    const buttons = Array.from(chipsRef.current?.querySelectorAll<HTMLElement>('button') ?? []);
    buttons[Math.min(pending.index, buttons.length - 1)]?.focus();
  }, [languages]);

  const remove = (lang: string, index: number) => {
    focusAfterRemove.current = { index, from: languages };
    update({ spellcheck: { ...settings.spellcheck, languages: languages.filter((l) => l !== lang) } });
  };
  const openDialog = (dialog: 'add-language' | 'words') => navigate({ screen: 'settings', section: 'spelling', dialog }, { replace: true });

  return (
    <SettingsSectionFrame
      id="spelling"
      title="Spelling"
      lead="Spelling and grammar are checked when you run checks, spelling also while you type if you turn that on. On this computer, for every repository."
    >
      <SwitchRow
        title="Check spelling"
        description={
          <>
            A repository can still turn single spelling rules off for everyone in <Code>.gitedit/checks.json</Code>.
          </>
        }
        isSelected={settings.spellcheck.enabled}
        onChange={(enabled) => update({ spellcheck: { ...settings.spellcheck, enabled } })}
      />
      {settings.spellcheck.enabled ? (
        <SettingRow
          title="Default languages"
          description={
            <>
              Used for pages that set no language. A page can choose its own with <Code>lang: de</Code> at the top of the page, and a repository can set one for
              all its pages in <Code>.gitedit/checks.json</Code>. With several languages, a word is correct when one of them knows it.
            </>
          }
        >
          <div ref={chipsRef} className="ge-settings-chips" role="group" aria-label="Default languages">
            {languages.map((lang, i) => {
              const name = languageName(lang, dictionaries);
              return (
                <span key={lang} className="ge-settings-chip">
                  {name}
                  <IconButton
                    icon="x"
                    size={20}
                    iconSize={12}
                    strokeWidth={2.2}
                    label={`Remove ${name}`}
                    hint={`Press to remove ${name} from your default languages`}
                    onPress={() => remove(lang, i)}
                  />
                </span>
              );
            })}
            <Button
              size={28}
              icon="plus"
              iconSize={13}
              className="ge-settings-add-language"
              aria-haspopup="dialog"
              hint="Press to add a default language"
              onPress={() => openDialog('add-language')}
            >
              Add language…
            </Button>
          </div>
          {languages.length === 0 ? (
            <div className="ge-settings-row__note">With no default language, spelling is checked only on pages and in repositories that set one.</div>
          ) : null}
          <div className="ge-settings-row__note">
            {services.app.info.shell === 'web'
              ? 'The web app has the built-in languages for now. The desktop app downloads the others.'
              : 'A dictionary is downloaded once per language, then spelling works offline.'}
          </div>
        </SettingRow>
      ) : null}
      <SettingRow
        title="My dictionary"
        description={
          <>
            <span className="ge-settings-count">{plural(words.length, 'word')}</span> that {words.length === 1 ? 'counts' : 'count'} as correct in every
            language and every repository, on this computer only. Words for everyone go in a repository’s project dictionary.
          </>
        }
        control={
          <Button size={32} aria-haspopup="dialog" hint="Press to see and change the words in your dictionary" onPress={() => openDialog('words')}>
            Edit words…
          </Button>
        }
      />
      <SwitchRow
        title="Check grammar and style"
        description={
          <>
            Finds mistakes such as “a apple” or “their” for “they’re”, on English pages only. Checked on this computer, nothing is sent anywhere. The first
            check after starting the app takes a few seconds longer.
          </>
        }
        isSelected={settings.grammar.enabled}
        onChange={(enabled) => update({ grammar: { enabled } })}
      />
      <SwitchRow
        title="Check while typing"
        description="Underlines misspelled and repeated words, leftover conflict markers and possible secrets on the page you are editing, a moment after you stop typing. Links, grammar and the other checks still wait until you run checks."
        isSelected={settings.checksWhileTyping}
        onChange={(checksWhileTyping) => update({ checksWhileTyping })}
      />
    </SettingsSectionFrame>
  );
}
