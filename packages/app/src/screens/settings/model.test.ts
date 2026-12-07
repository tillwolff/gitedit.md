import { afterEach, describe, expect, it } from 'vitest';
import { buildTreeSnapshotFromSpec } from '@gitedit/workspace';
import { GitEditError } from '@gitedit/platform';
import { createMockServices } from '../../services/mock/index';
import { describeError, settingsRouteFor } from '../../services/errors';
import type { DictionaryView, UpdateView } from '../../services/types';
import { rememberRouteBeforeSettings, repositoryHome, resetSettingsBackTarget, settingsBackTarget } from './backTarget';
import { cancelDictionaryDownload, dictionaryDownloads, dismissDictionaryDownload, downloadErrorMessage, startDictionaryDownload } from './dictionaryDownloads';
import {
  chosenGitUnusable,
  dictionaryOfLanguage,
  gitStatusLine,
  isBetaVersion,
  languageInUse,
  languageName,
  licenseLabel,
  shortVersion,
  updateStatusLine,
  wordProblem,
} from './model';

const dict = (lang: string, name: string): DictionaryView => ({ lang, name, installed: false, bundled: false, bytes: 1, license: 'MIT' });
const CATALOGUE = [
  dict('en-US', 'English (US)'),
  dict('en-GB', 'English (UK)'),
  dict('de-DE', 'German (Germany)'),
  dict('de-AT', 'German (Austria)'),
  dict('fr', 'French'),
];

describe('Settings model: the Updates status line (D-35)', () => {
  const now = new Date('2026-10-15T12:00:00Z');
  const base: UpdateView = {
    supported: true,
    unsupportedReason: null,
    currentVersion: '0.8.0',
    automatic: true,
    phase: 'idle',
    available: null,
    progress: null,
    lastCheckedAt: null,
    error: null,
    asksForPassword: false,
    installerReady: false,
  };
  const offered = { version: '0.9.0', size: 200, releaseNotesUrl: null, downloadUrl: null };
  const line = (patch: Partial<UpdateView>) => updateStatusLine({ ...base, ...patch }, now);

  it('says what the updater is doing', () => {
    expect(line({})).toEqual({ kind: 'ok', text: 'Not checked for updates yet.' });
    expect(line({ lastCheckedAt: '2026-10-15T11:55:00Z' })).toEqual({ kind: 'ok', text: 'GitEdit is up to date. Checked 5 min ago.' });
    expect(line({ phase: 'checking' })).toEqual({ kind: 'busy', text: 'Checking for updates…' });
    expect(line({ phase: 'downloading', available: offered, progress: { received: 50, total: 200 } })).toEqual({
      kind: 'busy',
      text: 'Downloading version 0.9.0… 25 %',
    });
    // Never past 100 %, whatever arrives (a network that answers every range with the whole file, 1122 % on beta.3).
    expect(line({ phase: 'downloading', available: offered, progress: { received: 2244, total: 200 } }).text).toBe('Downloading version 0.9.0… 100 %');
    expect(line({ phase: 'ready', available: offered })).toEqual({ kind: 'ready', text: 'Version 0.9.0 is ready to install.' });
    expect(line({ phase: 'installing', available: offered }).kind).toBe('busy');
  });

  it('warns about failures and copies that cannot update', () => {
    const error = { code: 'NETWORK' as const, message: 'No connection.' };
    expect(line({ error })).toEqual({ kind: 'warning', text: 'No connection.' });
    expect(line({ error, available: offered })).toEqual({ kind: 'warning', text: 'Version 0.9.0 could not be downloaded. No connection.' });
    expect(line({ error, available: { ...offered, downloadUrl: 'https://site.example/download/windows/0.9.0' } }).text).toBe(
      'Version 0.9.0 could not be downloaded. No connection. Download it from the website and install it yourself.',
    );
    expect(line({ error, available: offered, phase: 'ready' })).toEqual({ kind: 'warning', text: 'Version 0.9.0 could not be installed. No connection.' });
    expect(line({ supported: false, unsupportedReason: 'dev' }).text).toBe('This is a development build. Only the installed app updates itself.');
    expect(line({ supported: false, unsupportedReason: 'not-installed' }).kind).toBe('warning');
    // A Microsoft Store copy is not a problem: the Store updates it (D-53).
    expect(line({ supported: false, unsupportedReason: 'store' })).toEqual({
      kind: 'ok',
      text: 'Installed from the Microsoft Store, which keeps GitEdit up to date.',
    });
    expect(line({ supported: false, unsupportedReason: 'unsigned' }).text).toBe(
      'GitEdit cannot update itself on macOS yet. Download new versions from the website.',
    );
  });

  it('tells the beta by its version (D-41)', () => {
    expect(isBetaVersion('0.11.0-beta.3')).toBe(true);
    for (const version of ['0.11.0', '0.11.0-beta', '0.11.0-rc.1', '']) expect(isBetaVersion(version)).toBe(false);
  });
});

describe('Settings model', () => {
  it('names languages from the catalogue, however the tag is written', () => {
    expect(languageName('en-US', CATALOGUE)).toBe('English (US)');
    expect(languageName('de_at', CATALOGUE)).toBe('German (Austria)');
    expect(languageName('DE-de', CATALOGUE)).toBe('German (Germany)');
    expect(languageName('de', CATALOGUE)).toBe('German (Germany)');
    expect(languageName('fr', CATALOGUE)).toBe('French');
    expect(languageName('de-LU', CATALOGUE)).toBe('de-LU');
    expect(languageName('xx', CATALOGUE)).toBe('xx');
    expect(dictionaryOfLanguage('en', CATALOGUE)?.lang).toBe('en-US');
  });

  it('knows which catalogue languages are in use', () => {
    expect(languageInUse('de-DE', ['en-US', 'de'], CATALOGUE)).toBe(true);
    expect(languageInUse('de-AT', ['en-US', 'de'], CATALOGUE)).toBe(false);
    expect(languageInUse('en-GB', ['en_gb'], CATALOGUE)).toBe(true);
    expect(languageInUse('fr', [], CATALOGUE)).toBe(false);
  });

  it('validates a word for the personal dictionary: one word, no spaces, not listed yet (exact spelling)', () => {
    expect(wordProblem('', [])).toBe('empty');
    expect(wordProblem('   ', [])).toBe('empty');
    expect(wordProblem('two words', [])).toBe('spaces');
    expect(wordProblem('tab\there', [])).toBe('spaces');
    expect(wordProblem('Kubernetes', ['Kubernetes'])).toBe('duplicate');
    expect(wordProblem('  Kubernetes ', ['Kubernetes'])).toBe('duplicate');
    expect(wordProblem('kubernetes', ['Kubernetes'])).toBeNull();
    expect(wordProblem('Grafana', ['Kubernetes'])).toBeNull();
  });

  it('describes the git program in use: where it comes from, too old, missing, a chosen one that cannot be used', () => {
    const git = (source: 'found' | 'chosen' | 'bundled', supported = true) => ({
      path: '/usr/bin/git',
      version: supported ? '2.47.1' : '2.30.2',
      source,
      supported,
    });
    expect(gitStatusLine({ inUse: git('found'), chosenPath: null })).toEqual({ kind: 'in-use', label: 'Found automatically', version: '2.47.1' });
    expect(gitStatusLine({ inUse: git('chosen'), chosenPath: '/usr/bin/git' })).toEqual({ kind: 'in-use', label: 'Chosen by you', version: '2.47.1' });
    expect(gitStatusLine({ inUse: git('bundled'), chosenPath: null })).toEqual({ kind: 'in-use', label: 'Built into GitEdit', version: '2.47.1' });
    expect(gitStatusLine({ inUse: git('found', false), chosenPath: null })).toEqual({ kind: 'too-old', version: '2.30.2' });
    expect(gitStatusLine({ inUse: git('chosen', false), chosenPath: '/usr/bin/git' })).toEqual({ kind: 'too-old', version: '2.30.2' });
    expect(gitStatusLine({ inUse: null, chosenPath: null })).toEqual({ kind: 'missing' });

    expect(chosenGitUnusable({ inUse: git('found'), chosenPath: null })).toBe(false);
    expect(chosenGitUnusable({ inUse: git('chosen'), chosenPath: '/usr/bin/git' })).toBe(false);
    // Chosen but too old and nothing else found: it is still the one in use (the status line says it is too old).
    expect(chosenGitUnusable({ inUse: git('chosen', false), chosenPath: '/usr/bin/git' })).toBe(false);
    expect(chosenGitUnusable({ inUse: git('found'), chosenPath: '/opt/git/bin/git' })).toBe(true);
    expect(chosenGitUnusable({ inUse: null, chosenPath: '/opt/git/bin/git' })).toBe(true);
  });

  it('shortens versions and licences for display', () => {
    expect(shortVersion('2.39.0')).toBe('2.39');
    expect(shortVersion('2.40.1')).toBe('2.40.1');
    expect(licenseLabel('(MIT AND BSD)')).toBe('MIT AND BSD');
    expect(licenseLabel('GPL-3.0')).toBe('GPL-3.0');
    expect(licenseLabel('(MIT OR (GPL-2.0 AND BSD))')).toBe('(MIT OR (GPL-2.0 AND BSD))');
  });
});

describe('Settings back target', () => {
  afterEach(() => resetSettingsBackTarget());

  it('goes to Welcome when nothing was remembered and no repository is open', () => {
    expect(settingsBackTarget(null, null)).toEqual({ screen: 'welcome' });
    expect(settingsBackTarget(null, { screen: 'page', path: 'docs/a.md' })).toEqual({ screen: 'welcome' });
  });

  it('returns to the repository screen it was opened from while that repository is open', () => {
    rememberRouteBeforeSettings({ screen: 'page', path: 'docs/guides/deploy.md' }, 'repo-1');
    expect(settingsBackTarget('repo-1', null)).toEqual({ screen: 'page', path: 'docs/guides/deploy.md' });
    // Another repository is open now: its recent page, else Welcome.
    expect(settingsBackTarget('repo-2', { screen: 'page', path: 'docs/x.md' })).toEqual({ screen: 'page', path: 'docs/x.md' });
    expect(settingsBackTarget(null, null)).toEqual({ screen: 'welcome' });
  });

  it('returns to screens without a repository (Welcome, Setup) as they were', () => {
    rememberRouteBeforeSettings({ screen: 'setup', absPath: '/home/maria/src/x' }, null);
    expect(settingsBackTarget(null, null)).toEqual({ screen: 'setup', absPath: '/home/maria/src/x' });
    rememberRouteBeforeSettings({ screen: 'welcome' }, null);
    expect(settingsBackTarget('repo-1', { screen: 'page', path: 'docs/x.md' })).toEqual({ screen: 'welcome' });
  });

  it('never remembers Settings itself', () => {
    rememberRouteBeforeSettings({ screen: 'changes' }, 'repo-1');
    rememberRouteBeforeSettings({ screen: 'settings', section: 'git' }, 'repo-1');
    expect(settingsBackTarget('repo-1', null)).toEqual({ screen: 'changes' });
  });

  it('a repository screen remembered while no repository was open (redirecting to Welcome) is not used', () => {
    rememberRouteBeforeSettings({ screen: 'page', path: 'docs/a.md' }, null);
    expect(settingsBackTarget('repo-1', null)).toEqual({ screen: 'welcome' });
  });

  it('knows the home page of a repository: its root page, else the first page in title order', () => {
    expect(repositoryHome(null)).toBeNull();
    const withRoot = buildTreeSnapshotFromSpec({ docsRoot: 'docs', title: 'Platform docs', children: [{ kind: 'page', name: 'a.md', title: 'A' }] });
    expect(repositoryHome(withRoot)).toEqual({ screen: 'page', path: 'docs/README.md' });
    const plain = buildTreeSnapshotFromSpec({
      docsRoot: '',
      title: null,
      children: [
        { kind: 'assetFolder', name: 'images', children: [{ kind: 'asset', name: 'a.png' }] },
        { kind: 'plainFolder', name: 'zeta', children: [{ kind: 'page', name: 'z.md', title: 'Zebra' }] },
        {
          kind: 'plainFolder',
          name: 'alpha',
          title: 'Alpha',
          children: [
            { kind: 'page', name: 'b.md', title: 'Bravo' },
            { kind: 'page', name: 'a.md', title: 'Apple' },
          ],
        },
      ],
    });
    expect(repositoryHome(plain)).toEqual({ screen: 'page', path: 'alpha/a.md' });
    const empty = buildTreeSnapshotFromSpec({ docsRoot: 'docs', title: null, children: [{ kind: 'plainFolder', name: 'empty' }] });
    expect(repositoryHome(empty)).toBeNull();
  });
});

describe('guided action "Open settings" (services/errors)', () => {
  it('opens the Git section for a missing or too old git', () => {
    expect(settingsRouteFor(describeError(new GitEditError('GIT_NOT_FOUND', 'git was not found.')))).toEqual({ screen: 'settings', section: 'git' });
    expect(settingsRouteFor(describeError(new GitEditError('GIT_TOO_OLD', 'git 2.30 is too old.')))).toEqual({ screen: 'settings', section: 'git' });
    const guide = describeError(new GitEditError('GIT_NOT_FOUND', 'x'));
    expect(guide.actions).toEqual([{ id: 'open-settings', label: 'Open settings', section: 'git' }]);
  });

  it('opens Settings as it is for any other guide', () => {
    expect(settingsRouteFor(describeError(new GitEditError('NETWORK', 'offline')))).toEqual({ screen: 'settings' });
    expect(settingsRouteFor({ actions: [{ id: 'open-settings', label: 'Open settings' }] })).toEqual({ screen: 'settings' });
  });
});

describe('dictionary downloads (Add language…)', () => {
  it('downloads, reports progress, then adds the language once', async () => {
    const s = createMockServices({ latencyMs: 5 });
    const seen: string[] = [];
    const stop = dictionaryDownloads(s).subscribe((m) => seen.push(m.get('de-DE')?.status ?? 'none'));
    const done: string[] = [];
    startDictionaryDownload(s, 'de-DE', { onDone: () => done.push('de-DE') });
    startDictionaryDownload(s, 'de-DE'); // already running: no second download
    expect(dictionaryDownloads(s).get().get('de-DE')).toMatchObject({ status: 'downloading', error: null });
    await expect.poll(() => s.settings.value.get().spellcheck.languages).toEqual(['en-US', 'de-DE']);
    await expect.poll(() => dictionaryDownloads(s).get().size).toBe(0);
    expect(done).toEqual(['de-DE']);
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'de-DE')?.installed).toBe(true);
    expect(seen.filter((x) => x === 'downloading').length).toBeGreaterThan(1);
    expect(s.tasks.list.get().filter((t) => t.title.includes('German (Germany)'))).toHaveLength(1);
    stop();
  });

  it('does not add a language that is already in use', async () => {
    const s = createMockServices({ latencyMs: 0 });
    await s.settings.update({ spellcheck: { enabled: true, languages: ['de-DE'] } });
    startDictionaryDownload(s, 'de-DE');
    await expect.poll(() => s.checks.dictionaries.get().find((d) => d.lang === 'de-DE')?.installed).toBe(true);
    await expect.poll(() => dictionaryDownloads(s).get().size).toBe(0);
    expect(s.settings.value.get().spellcheck.languages).toEqual(['de-DE']);
  });

  it('does not add a language chosen with another spelling of its tag (de for German (Germany))', async () => {
    const s = createMockServices({ latencyMs: 0 });
    await s.settings.update({ spellcheck: { enabled: true, languages: ['en-US', 'de'] } });
    startDictionaryDownload(s, 'de-DE');
    await expect.poll(() => s.checks.dictionaries.get().find((d) => d.lang === 'de-DE')?.installed).toBe(true);
    await expect.poll(() => dictionaryDownloads(s).get().size).toBe(0);
    expect(s.settings.value.get().spellcheck.languages).toEqual(['en-US', 'de']);
  });

  it('a cancelled download leaves no trace', async () => {
    const s = createMockServices({ latencyMs: 20 });
    startDictionaryDownload(s, 'fr');
    cancelDictionaryDownload(s, 'fr');
    await expect.poll(() => dictionaryDownloads(s).get().size).toBe(0);
    expect(s.settings.value.get().spellcheck.languages).toEqual(['en-US']);
    expect(s.checks.dictionaries.get().find((d) => d.lang === 'fr')?.installed).toBe(false);
  });

  it('a failed download stays with its error until retried or dismissed', async () => {
    const s = createMockServices({ latencyMs: 0 });
    s.mock.failNext('checks.installDictionary', 'NETWORK', 'offline');
    const failed: string[] = [];
    startDictionaryDownload(s, 'fr', { onFailed: (m) => failed.push(m), onDone: () => failed.push('done?') });
    await expect.poll(() => dictionaryDownloads(s).get().get('fr')?.status).toBe('failed');
    expect(failed).toEqual(['The download failed. Check the connection and try again.']);
    expect(dictionaryDownloads(s).get().get('fr')?.error).toBe('The download failed. Check the connection and try again.');
    dismissDictionaryDownload(s, 'fr');
    expect(dictionaryDownloads(s).get().size).toBe(0);
    s.mock.failNext('checks.installDictionary', 'CONFLICT', 'checksum');
    startDictionaryDownload(s, 'fr');
    await expect.poll(() => dictionaryDownloads(s).get().get('fr')?.error).toBe('The download was damaged and was not used. Try again.');
    startDictionaryDownload(s, 'fr');
    await expect.poll(() => s.settings.value.get().spellcheck.languages).toEqual(['en-US', 'fr']);
    expect(dictionaryDownloads(s).get().size).toBe(0);
  });

  it('keeps downloads per services instance', () => {
    const a = createMockServices({ latencyMs: 50 });
    const b = createMockServices({ latencyMs: 50 });
    startDictionaryDownload(a, 'fr');
    expect(dictionaryDownloads(a).get().has('fr')).toBe(true);
    expect(dictionaryDownloads(b).get().size).toBe(0);
    cancelDictionaryDownload(a, 'fr');
  });

  it('says what went wrong in plain words', () => {
    expect(downloadErrorMessage(new GitEditError('NOT_FOUND', 'x'))).toBe('This language has no dictionary to download.');
    expect(downloadErrorMessage(new GitEditError('IO_ERROR', 'The disk is full.'))).toBe('The disk is full.');
    expect(downloadErrorMessage('nope')).toBe('The download failed.');
  });
});
