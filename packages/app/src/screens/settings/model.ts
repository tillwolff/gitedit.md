import type { SettingsSection } from '../../router';
import { agoLabel } from '../../services/format';
import type { DictionaryView, GitProgramSource, GitProgramView, UpdateView } from '../../services/types';

/** Section list labels, in the order of `SETTINGS_SECTIONS` (Settings board). */
export const SECTION_TITLES: Readonly<Record<SettingsSection, string>> = {
  appearance: 'Appearance',
  editing: 'Pages and editing',
  spelling: 'Spelling',
  checks: 'Checks',
  changes: 'Changes and compare',
  diagrams: 'Diagrams',
  git: 'Git',
  accounts: 'Accounts',
  ai: 'AI',
  updates: 'Updates',
  version: 'Version and release notes',
};

/** `de_de` → `de-de`: the comparable form of a BCP-47 tag. */
function tagKey(lang: string): string {
  return lang.trim().replace(/_/g, '-').toLowerCase();
}

/**
 * The catalogue entry of a language tag from the settings (FR-CHECK-14): the exact tag, ignoring case and `_` for
 * `-`; a bare language (`de`) matches the first catalogue entry of that language (`de-DE`). `undefined` for a tag
 * the catalogue does not know.
 */
export function dictionaryOfLanguage(lang: string, dictionaries: readonly DictionaryView[]): DictionaryView | undefined {
  const key = tagKey(lang);
  return dictionaries.find((d) => tagKey(d.lang) === key) ?? (key.includes('-') ? undefined : dictionaries.find((d) => tagKey(d.lang).split('-')[0] === key));
}

/** The name a language chip shows: the catalogue name (`German (Germany)`), else the tag as written. */
export function languageName(lang: string, dictionaries: readonly DictionaryView[]): string {
  return dictionaryOfLanguage(lang, dictionaries)?.name ?? lang;
}

/** Whether `lang` (a catalogue tag) is one of the chosen languages, however they are written. */
export function languageInUse(lang: string, chosen: readonly string[], dictionaries: readonly DictionaryView[]): boolean {
  return chosen.some((c) => dictionaryOfLanguage(c, dictionaries)?.lang === lang || tagKey(c) === tagKey(lang));
}

/** An SPDX expression as the language list shows it: without the outer parentheses (`(MIT AND BSD)` → `MIT AND BSD`). */
export function licenseLabel(license: string): string {
  const m = /^\((.*)\)$/.exec(license.trim());
  return m && !/[()]/.test(m[1]!) ? m[1]! : license.trim();
}

/** Why a word cannot be added to the personal dictionary ("Edit words…"): one word, no spaces, not there yet. */
export type WordProblem = 'empty' | 'spaces' | 'duplicate';

/** Checks the text of "Add a word" (trimmed): `null` when it can be added. Duplicates compare exactly (Hunspell casing). */
export function wordProblem(text: string, words: readonly string[]): WordProblem | null {
  const word = text.trim();
  if (word === '') return 'empty';
  if (/\s/.test(word)) return 'spaces';
  if (words.includes(word)) return 'duplicate';
  return null;
}

/** The Git section's status line under the path (Settings board: "Found automatically · git 2.47.1"). */
export type GitStatusLine =
  | { readonly kind: 'in-use'; readonly label: string; readonly version: string }
  | { readonly kind: 'too-old'; readonly version: string }
  | { readonly kind: 'missing' };

const GIT_SOURCE_LABELS: Readonly<Record<GitProgramSource, string>> = {
  found: 'Found automatically',
  chosen: 'Chosen by you',
  bundled: 'Built into GitEdit',
};

/** What the status line says about the git in use: where it comes from and its version, or why it cannot be used. */
export function gitStatusLine(view: GitProgramView): GitStatusLine {
  const git = view.inUse;
  if (!git) return { kind: 'missing' };
  if (!git.supported) return { kind: 'too-old', version: git.version };
  return { kind: 'in-use', label: GIT_SOURCE_LABELS[git.source], version: git.version };
}

/** A git program was chosen in Settings, but another one is in use (the chosen one no longer runs as git). */
export function chosenGitUnusable(view: GitProgramView): boolean {
  return view.chosenPath !== null && view.inUse?.source !== 'chosen';
}

/** `2.39.0` → `2.39` (the Git section's "Needs git 2.39 or newer"). */
export function shortVersion(version: string): string {
  return version.replace(/^(\d+\.\d+)\.0$/, '$1');
}

/** Text sizes (`fontScale`, percent). */
export const FONT_SCALES: readonly number[] = [90, 100, 110, 125];

/**
 * The Updates section's status line (D-35): `ok` (up to date), `busy` (checking, downloading, installing), `ready` (a
 * downloaded version waits for "Restart to update"), `warning` (the last attempt failed, or this copy cannot update).
 */
export interface UpdateStatusLine {
  readonly kind: 'ok' | 'busy' | 'ready' | 'warning';
  readonly text: string;
}

/**
 * Whether the running app is GitEdit.md Beta (D-41): a separate app whose versions are `x.y.z-beta.n` and which updates
 * to new betas only.
 */
export function isBetaVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+-beta\.\d+$/.test(version);
}

export function updateStatusLine(view: UpdateView, now: Date): UpdateStatusLine {
  const offered = view.available?.version;
  if (!view.supported) {
    if (view.unsupportedReason === 'dev') return { kind: 'warning', text: 'This is a development build. Only the installed app updates itself.' };
    if (view.unsupportedReason === 'store') return { kind: 'ok', text: 'Installed from the Microsoft Store, which keeps GitEdit up to date.' };
    if (view.unsupportedReason === 'unsigned')
      return { kind: 'warning', text: 'GitEdit cannot update itself on macOS yet. Download new versions from the website.' };
    return {
      kind: 'warning',
      text: 'This copy of GitEdit was not installed with its installer, so it cannot update itself. Download new versions from the website.',
    };
  }
  switch (view.phase) {
    case 'checking':
      return { kind: 'busy', text: 'Checking for updates…' };
    case 'downloading': {
      // Never past 100 %, whatever electron-updater reports (main stops a download that overruns).
      const percent = view.progress && view.progress.total > 0 ? Math.min(100, Math.floor((view.progress.received / view.progress.total) * 100)) : 0;
      return { kind: 'busy', text: `Downloading version ${offered ?? ''}… ${percent} %` };
    }
    case 'installing':
      return { kind: 'busy', text: `Installing version ${offered ?? ''}… GitEdit restarts in a moment.` };
    case 'ready':
      if (view.error) return { kind: 'warning', text: `Version ${offered ?? ''} could not be installed. ${view.error.message}` };
      return { kind: 'ready', text: `Version ${offered ?? ''} is ready to install.${view.asksForPassword ? ' Installing asks for your password.' : ''}` };
    default:
      if (view.error && offered) {
        const byHand = view.available?.downloadUrl ? ' Download it from the website and install it yourself.' : '';
        return { kind: 'warning', text: `Version ${offered} could not be downloaded. ${view.error.message}${byHand}` };
      }
      if (view.error) return { kind: 'warning', text: view.error.message };
      if (view.lastCheckedAt === null) return { kind: 'ok', text: 'Not checked for updates yet.' };
      return { kind: 'ok', text: `GitEdit is up to date. Checked ${agoLabel(view.lastCheckedAt, now)}.` };
  }
}
